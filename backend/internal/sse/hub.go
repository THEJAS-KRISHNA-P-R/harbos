package sse

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	pgNotifyChannel   = "harbouros_sse_events"
	maxNotifyPayload  = 7400
	maxNotifyBatch    = 32
	maxHistoryTenants = 256
)

type Event struct {
	ID       int64
	TenantID string
	FloorID  string // optional; empty broadcasts to all floors in tenant
	Type     string
	Payload  string
}

type bridgeMessage struct {
	Origin   string `json:"o"`
	TenantID string `json:"t"`
	FloorID  string `json:"f,omitempty"`
	Type     string `json:"y"`
	Payload  string `json:"p"`
}

type subscriber struct {
	tenantID string
	floorID  string
	ch       chan Event
}

// Hub fans out real-time auction floor events per tenant/floor with monotonic IDs,
// Last-Event-ID replay buffer, 15s Cloud Run heartbeats, optional PostgreSQL
// LISTEN/NOTIFY cross-instance pub/sub, and clean stream draining on shutdown.
type Hub struct {
	instanceID  string
	seq         atomic.Int64
	heartbeat   time.Duration
	maxHistory  int
	mu          sync.RWMutex
	subscribers map[string]map[*subscriber]struct{} // keyed by tenantID
	history     map[string][]Event                  // keyed by tenantID

	closed    chan struct{}
	closeOnce sync.Once

	pgNotifyCh       chan string
	cacheInvalidator func(prefix string)
}

const bridgeCacheInvalidateType = "__CACHE_INVALIDATE__"

func randomInstanceID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func NewHub(heartbeat time.Duration, maxHistory int) *Hub {
	if heartbeat <= 0 {
		heartbeat = 15 * time.Second
	}
	if maxHistory <= 0 {
		maxHistory = 256
	}
	return &Hub{
		instanceID:  randomInstanceID(),
		heartbeat:   heartbeat,
		maxHistory:  maxHistory,
		subscribers: make(map[string]map[*subscriber]struct{}),
		history:     make(map[string][]Event),
		closed:      make(chan struct{}),
	}
}

// Close immediately drains all open SSE connections so http.Server.Shutdown
// completes cleanly on SIGTERM without waiting for idle timeout.
func (h *Hub) Close() {
	h.closeOnce.Do(func() {
		close(h.closed)
	})
}

// SetRemoteCacheInvalidator registers a callback triggered when another replica
// publishes a cache invalidation prefix over PostgreSQL LISTEN/NOTIFY.
func (h *Hub) SetRemoteCacheInvalidator(fn func(prefix string)) {
	h.mu.Lock()
	h.cacheInvalidator = fn
	h.mu.Unlock()
}

// PublishCacheInvalidation notifies peer replicas to drop cached keys matching prefix.
func (h *Hub) PublishCacheInvalidation(prefix string) {
	prefix = strings.TrimSpace(prefix)
	if prefix == "" {
		return
	}
	h.mu.RLock()
	ch := h.pgNotifyCh
	h.mu.RUnlock()
	if ch == nil {
		return
	}
	raw, err := json.Marshal(bridgeMessage{
		Origin:  h.instanceID,
		Type:    bridgeCacheInvalidateType,
		Payload: prefix,
	})
	if err != nil || len(raw) > maxNotifyPayload {
		return
	}
	select {
	case ch <- string(raw):
	default:
		// Non-blocking: peer TTLs are short (2-15s) so dropping under extreme saturation is safe.
	}
}

func (h *Hub) handleBridgeMessage(msg bridgeMessage) {
	if msg.Origin == h.instanceID {
		return
	}
	if msg.Type == bridgeCacheInvalidateType {
		if msg.Payload != "" {
			h.mu.RLock()
			fn := h.cacheInvalidator
			h.mu.RUnlock()
			if fn != nil {
				fn(msg.Payload)
			}
		}
		return
	}
	if msg.TenantID == "" {
		return
	}
	h.broadcastLocal(msg.TenantID, msg.FloorID, msg.Type, msg.Payload)
}

// StartPGBridge enables multi-instance SSE fan-out over PostgreSQL LISTEN/NOTIFY.
// If the backend database does not support LISTEN (e.g. embedded dev bridges),
// it degrades gracefully to local-only fan-out without failing the server.
func (h *Hub) StartPGBridge(ctx context.Context, connStr string) {
	connStr = strings.TrimSpace(connStr)
	if connStr == "" {
		return
	}
	notifyCh := make(chan string, 256)
	h.mu.Lock()
	h.pgNotifyCh = notifyCh
	h.mu.Unlock()

	// Outbound NOTIFY dispatcher
	go h.runNotifier(ctx, connStr, notifyCh)
	// Inbound LISTEN receiver
	go h.runListener(ctx, connStr)
}

func (h *Hub) runNotifier(ctx context.Context, connStr string, notifyCh <-chan string) {
	var conn *pgx.Conn
	defer func() {
		if conn != nil {
			_ = conn.Close(context.Background())
		}
	}()

	for {
		select {
		case <-ctx.Done():
			return
		case <-h.closed:
			return
		case raw := <-notifyCh:
			batch := make([]string, 1, maxNotifyBatch)
			batch[0] = raw
		drainLoop:
			for len(batch) < maxNotifyBatch {
				select {
				case next := <-notifyCh:
					batch = append(batch, next)
				default:
					break drainLoop
				}
			}
			if conn == nil || conn.IsClosed() {
				dialCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
				c, err := pgx.Connect(dialCtx, connStr)
				cancel()
				if err != nil {
					continue
				}
				conn = c
			}
			execCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
			var err error
			if len(batch) == 1 {
				_, err = conn.Exec(execCtx, `SELECT pg_notify($1, $2)`, pgNotifyChannel, batch[0])
			} else {
				_, err = conn.Exec(execCtx, `SELECT pg_notify($1, m) FROM unnest($2::text[]) AS m`, pgNotifyChannel, batch)
			}
			if err != nil {
				_ = conn.Close(context.Background())
				conn = nil
			}
			cancel()
		}
	}
}

func (h *Hub) runListener(ctx context.Context, connStr string) {
	backoff := time.Second
	for {
		select {
		case <-ctx.Done():
			return
		case <-h.closed:
			return
		default:
		}

		dialCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		conn, err := pgx.Connect(dialCtx, connStr)
		cancel()
		if err != nil {
			select {
			case <-ctx.Done():
				return
			case <-h.closed:
				return
			case <-time.After(backoff):
				if backoff < 15*time.Second {
					backoff *= 2
				}
				continue
			}
		}

		if _, err := conn.Exec(ctx, "LISTEN "+pgNotifyChannel); err != nil {
			_ = conn.Close(context.Background())
			slog.Info("sse_pg_bridge_disabled", "reason", err.Error())
			return
		}
		backoff = time.Second

		for {
			n, err := conn.WaitForNotification(ctx)
			if err != nil {
				_ = conn.Close(context.Background())
				break
			}
			var msg bridgeMessage
			if err := json.Unmarshal([]byte(n.Payload), &msg); err != nil {
				continue
			}
			h.handleBridgeMessage(msg)
		}
	}
}

func (h *Hub) Publish(tenantID, floorID, eventType, payload string) Event {
	ev := h.broadcastLocal(tenantID, floorID, eventType, payload)

	h.mu.RLock()
	ch := h.pgNotifyCh
	h.mu.RUnlock()
	if ch != nil {
		if raw, err := json.Marshal(bridgeMessage{
			Origin:   h.instanceID,
			TenantID: tenantID,
			FloorID:  floorID,
			Type:     eventType,
			Payload:  payload,
		}); err == nil && len(raw) <= maxNotifyPayload {
			select {
			case ch <- string(raw):
			default:
				// Drop cross-instance notify if saturated rather than blocking auction pit
			}
		}
	}
	return ev
}

func (h *Hub) broadcastLocal(tenantID, floorID, eventType, payload string) Event {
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
	if len(h.history) > maxHistoryTenants {
		for tid := range h.history {
			if len(h.history) <= maxHistoryTenants {
				break
			}
			if tid != tenantID && len(h.subscribers[tid]) == 0 {
				delete(h.history, tid)
			}
		}
	}

	tenantSubs := h.subscribers[tenantID]
	targets := make([]*subscriber, 0, len(tenantSubs))
	for sub := range tenantSubs {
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
	counts := make(map[string]int64, len(h.subscribers))
	for tenantID, subs := range h.subscribers {
		if len(subs) > 0 {
			counts[tenantID] = int64(len(subs))
		}
	}
	return counts
}

func (h *Hub) ServeStream(w http.ResponseWriter, r *http.Request, tenantID, floorID string) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}

	// Exempt long-lived SSE connections from the server's 60s WriteTimeout.
	rc := http.NewResponseController(w)
	_ = rc.SetWriteDeadline(time.Time{})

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
	tenantSubs := h.subscribers[tenantID]
	if tenantSubs == nil {
		tenantSubs = make(map[*subscriber]struct{})
		h.subscribers[tenantID] = tenantSubs
	}
	tenantSubs[sub] = struct{}{}
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		if subs := h.subscribers[tenantID]; subs != nil {
			delete(subs, sub)
			if len(subs) == 0 {
				delete(h.subscribers, tenantID)
			}
		}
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
		case <-h.closed:
			_, _ = fmt.Fprintf(w, ": shutdown\n\n")
			flusher.Flush()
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
