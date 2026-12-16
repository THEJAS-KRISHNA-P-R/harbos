package sse

import (
	"encoding/json"
	"sync"
	"testing"
	"time"
)

func TestHubCrossReplicaCacheInvalidation(t *testing.T) {
	hubA := NewHub(15*time.Second, 32)
	hubB := NewHub(15*time.Second, 32)
	defer hubA.Close()
	defer hubB.Close()

	// Wire an in-memory channel to simulate PG LISTEN/NOTIFY transport between replicas A and B.
	ch := make(chan string, 16)
	hubA.mu.Lock()
	hubA.pgNotifyCh = ch
	hubA.mu.Unlock()

	var mu sync.Mutex
	var invalidated []string
	hubB.SetRemoteCacheInvalidator(func(prefix string) {
		mu.Lock()
		invalidated = append(invalidated, prefix)
		mu.Unlock()
	})

	hubA.PublishCacheInvalidation("tenant:TEN-MUN:")
	hubA.PublishCacheInvalidation("platform:tenants")

	for i := 0; i < 2; i++ {
		raw := <-ch
		var msg bridgeMessage
		if err := json.Unmarshal([]byte(raw), &msg); err != nil {
			t.Fatalf("unmarshal bridge msg: %v", err)
		}
		// Self-origin must be ignored
		hubA.handleBridgeMessage(msg)
		// Peer replica must execute invalidation callback
		hubB.handleBridgeMessage(msg)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(invalidated) != 2 {
		t.Fatalf("expected 2 remote invalidations on replica B, got %d (%v)", len(invalidated), invalidated)
	}
	if invalidated[0] != "tenant:TEN-MUN:" || invalidated[1] != "platform:tenants" {
		t.Fatalf("unexpected invalidation prefixes: %v", invalidated)
	}
}

func TestHubBridgeRoutesEventsAndIgnoresSelfOrigin(t *testing.T) {
	hub := NewHub(15*time.Second, 32)
	defer hub.Close()

	// Self-origin message is ignored
	hub.handleBridgeMessage(bridgeMessage{
		Origin:   hub.instanceID,
		TenantID: "TEN-1",
		Type:     "BID_PLACED",
		Payload:  `{"amount":100}`,
	})
	if len(hub.ReplaySince("TEN-1", "", 0)) != 0 {
		t.Fatalf("expected self-origin bridge message to be ignored")
	}

	// Remote-origin message broadcasts locally and enters replay history
	hub.handleBridgeMessage(bridgeMessage{
		Origin:   "remote-replica-99",
		TenantID: "TEN-1",
		FloorID:  "FLR-1",
		Type:     "BID_PLACED",
		Payload:  `{"amount":250}`,
	})
	hist := hub.ReplaySince("TEN-1", "FLR-1", 0)
	if len(hist) != 1 || hist[0].Type != "BID_PLACED" || hist[0].Payload != `{"amount":250}` {
		t.Fatalf("expected remote bridge event in replay history, got %+v", hist)
	}
}
