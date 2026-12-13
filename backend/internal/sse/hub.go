package sse

import (
	"fmt"
	"net/http"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

type Event struct {
	ID       int64
	TenantID string
	FloorID  string // optional; empty broadcasts to all floors in tenant
	Type     string
	Payload  string
}

type subscriber struct {
	tenantID string
	floorID  string
	ch       chan Event
}

// Hub fans out real-time auction floor events per tenant/floor with monotonic IDs,
// Last-Event-ID replay buffer, and 15s SSE heartbeats for Cloud Run compatibility.
type Hub struct {
	seq         atomic.Int64
	heartbeat   time.Duration
	maxHistory  int
	mu          sync.RWMutex
	subscribers map[*subscriber]struct{}
	history     map[string][]Event // keyed by tenantID
}

func NewHub(heartbeat time.Duration, maxHistory int) *Hub {
	if heartbeat <= 0 {
		heartbeat = 15 * time.Second
	}
	if maxHistory <= 0 {
		maxHistory = 256
	}
	return &Hub{
		heartbeat:   heartbeat,
		maxHistory:  maxHistory,
		subscribers: make(map[*subscriber]struct{}),
		history:     make(map[string][]Event),
	}
}

func (h *Hub) Publish(tenantID, floorID, eventType, payload string) Event {
	id := h.seq.Add(1)
	ev := Event{
		ID:       id,
		TenantID: tenantID,
		FloorID:  floorID,
		Type:     eventType,
		Payload:  payload,
	}

	h.mu.Lock()
	hist := append(h.history[tenantID], ev)
	if len(hist) > h.maxHistory {
		hist = hist[len(hist)-h.maxHistory:]
	}
	h.history[tenantID] = hist

	targets := make([]*subscriber, 0, len(h.subscribers))
	for sub := range h.subscribers {
		if sub.tenantID != tenantID {
			continue
		}
		if sub.floorID != "" && floorID != "" && sub.floorID != floorID {
			continue
		}
		targets = append(targets, sub)
	}
	h.mu.Unlock()

	for _, sub := range targets {
		select {
		case sub.ch <- ev:
		default:
			// Slow consumer dropped rather than blocking pit broadcasts
		}
	}
	return ev
}

func (h *Hub) ReplaySince(tenantID, floorID string, lastEventID int64) []Event {
	h.mu.RLock()
	defer h.mu.RUnlock()
	hist := h.history[tenantID]
	var out []Event
	for _, ev := range hist {
		if ev.ID <= lastEventID {
			continue
		}
		if floorID != "" && ev.FloorID != "" && ev.FloorID != floorID {
			continue
		}
		out = append(out, ev)
	}
	return out
}

func (h *Hub) ClientCountsByTenant() map[string]int64 {
	h.mu.RLock()
	defer h.mu.RUnlock()
	counts := make(map[string]int64)
	for sub := range h.subscribers {
		counts[sub.tenantID]++
	}
	return counts
}

func (h *Hub) ServeStream(w http.ResponseWriter, r *http.Request, tenantID, floorID string) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache, no-store")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	sub := &subscriber{
		tenantID: tenantID,
		floorID:  floorID,
		ch:       make(chan Event, 64),
	}

	h.mu.Lock()
	h.subscribers[sub] = struct{}{}
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		delete(h.subscribers, sub)
		h.mu.Unlock()
	}()

	// Replay missed events if client sent Last-Event-ID
	if rawLast := r.Header.Get("Last-Event-ID"); rawLast != "" {
		if lastID, err := strconv.ParseInt(rawLast, 10, 64); err == nil {
			for _, ev := range h.ReplaySince(tenantID, floorID, lastID) {
				_, _ = fmt.Fprintf(w, "id: %d\nevent: %s\ndata: %s\n\n", ev.ID, ev.Type, ev.Payload)
			}
			flusher.Flush()
		}
	}

	_, _ = fmt.Fprintf(w, ": connected\n\n")
	flusher.Flush()

	ticker := time.NewTicker(h.heartbeat)
	defer ticker.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case ev := <-sub.ch:
			_, _ = fmt.Fprintf(w, "id: %d\nevent: %s\ndata: %s\n\n", ev.ID, ev.Type, ev.Payload)
			flusher.Flush()
		case <-ticker.C:
			_, _ = fmt.Fprintf(w, ": heartbeat %d\n\n", time.Now().UTC().Unix())
			flusher.Flush()
		}
	}
}
