package sse_test

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/harbouros/backend/internal/sse"
)

func TestHubFloorIsolationRingBufferAndReplay(t *testing.T) {
	hub := sse.NewHub(50*time.Millisecond, 3)

	// Publish 5 events on floor A + 1 on floor B + 1 on foreign tenant.
	// Ring buffer is tenant-scoped (max=3), so ten-a retains {n:4 (FLR-A), n:5 (FLR-A), floor:B (FLR-B)}.
	for i := 1; i <= 5; i++ {
		hub.Publish("ten-a", "FLR-A", "BID", fmt.Sprintf(`{"n":%d}`, i))
	}
	hub.Publish("ten-a", "FLR-B", "BID", `{"floor":"B"}`)
	hub.Publish("ten-b", "FLR-A", "BID", `{"tenant":"B"}`)

	t.Run("ring buffer bounds history and isolates floor+tenant", func(t *testing.T) {
		replay := hub.ReplaySince("ten-a", "FLR-A", 0)
		if len(replay) != 2 {
			t.Fatalf("expected 2 buffered FLR-A events (3rd slot is FLR-B), got %d", len(replay))
		}
		if replay[0].Payload != `{"n":4}` || replay[1].Payload != `{"n":5}` {
			t.Fatalf("unexpected ring buffer contents: %+v", replay)
		}
		// Replay strictly after event ID of replay[0]
		after := hub.ReplaySince("ten-a", "FLR-A", replay[0].ID)
		if len(after) != 1 || after[0].ID != replay[1].ID {
			t.Fatalf("expected 1 event after %d, got %+v", replay[0].ID, after)
		}
		// Floor B sees only its own event
		floorB := hub.ReplaySince("ten-a", "FLR-B", 0)
		if len(floorB) != 1 || floorB[0].Payload != `{"floor":"B"}` {
			t.Fatalf("floor B isolation failed: %+v", floorB)
		}
		// Foreign tenant sees only its own event
		foreign := hub.ReplaySince("ten-b", "FLR-A", 0)
		if len(foreign) != 1 || foreign[0].Payload != `{"tenant":"B"}` {
			t.Fatalf("tenant isolation failed: %+v", foreign)
		}
	})
}

func TestHubConcurrentPublishAndStreamRace(t *testing.T) {
	hub := sse.NewHub(40*time.Millisecond, 64)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hub.ServeStream(w, r, r.URL.Query().Get("tenant"), r.URL.Query().Get("floor"))
	}))
	defer ts.Close()

	var wg sync.WaitGroup
	// 4 concurrent SSE clients across 2 tenants
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			tenant := "ten-1"
			if idx%2 == 1 {
				tenant = "ten-2"
			}
			ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
			defer cancel()
			req, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"?tenant="+tenant+"&floor=FLR-A", nil)
			resp, err := http.DefaultClient.Do(req)
			if err == nil {
				_ = resp.Body.Close()
			}
		}(i)
	}
	// Concurrent publishers & metrics readers
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			hub.Publish("ten-1", "FLR-A", "TICK", fmt.Sprintf(`{"tick":%d}`, n))
			_ = hub.ClientCountsByTenant()
		}(i)
	}
	wg.Wait()

	// Verify Last-Event-ID + heartbeat streaming end-to-end
	ev := hub.Publish("ten-1", "FLR-A", "FINAL", `{"done":true}`)
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"?tenant=ten-1&floor=FLR-A", nil)
	req.Header.Set("Last-Event-ID", fmt.Sprintf("%d", ev.ID-1))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 4096)
	n, _ := resp.Body.Read(buf)
	_ = resp.Body.Close()
	if !strings.Contains(string(buf[:n]), "event: FINAL") {
		t.Fatalf("expected replayed FINAL event in stream, got: %s", string(buf[:n]))
	}
}

func TestHubCloseDrainsActiveStreams(t *testing.T) {
	hub := sse.NewHub(5*time.Second, 16)
	done := make(chan struct{})
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(done)
		hub.ServeStream(w, r, "ten-1", "")
	}))
	defer ts.Close()

	resp, err := http.Get(ts.URL)
	if err != nil {
		t.Fatalf("connect sse: %v", err)
	}
	defer resp.Body.Close()

	// Wait briefly until client is registered
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if hub.ClientCountsByTenant()["ten-1"] == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	hub.Close()

	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("Hub.Close() failed to drain active SSE stream promptly")
	}
}

