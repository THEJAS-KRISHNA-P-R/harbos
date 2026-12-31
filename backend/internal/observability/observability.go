package observability

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/harbouros/backend/internal/crypto/pqc"
)

// ErrorReporter abstracts Sentry-compatible error reporting (off by default via NoopErrorReporter).
type ErrorReporter interface {
	Enabled() bool
	CaptureException(ctx context.Context, err error, tags map[string]string)
}

type NoopErrorReporter struct{}

func (NoopErrorReporter) Enabled() bool                                              { return false }
func (NoopErrorReporter) CaptureException(context.Context, error, map[string]string) {}

type SentryErrorReporter struct {
	dsn        string
	endpoint   string
	publicKey  string
	env        string
	release    string
	httpClient *http.Client
}

var secretKeyRe = regexp.MustCompile(`(?i)(secret|token|password|pin|account_?number|authorization|cookie|key)`)

func NewErrorReporter(dsn, env, release string, client *http.Client) ErrorReporter {
	trimmed := strings.TrimSpace(dsn)
	if trimmed == "" {
		return NoopErrorReporter{}
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.User == nil || u.Host == "" {
		return NoopErrorReporter{}
	}
	projectID := strings.Trim(u.Path, "/")
	if projectID == "" {
		return NoopErrorReporter{}
	}
	pubKey := u.User.Username()
	if client == nil {
		client = &http.Client{
			Timeout: 3 * time.Second,
			Transport: &http.Transport{
				TLSClientConfig:     pqc.NewHybridTLSConfig(),
				MaxIdleConns:        16,
				MaxIdleConnsPerHost: 8,
				IdleConnTimeout:     90 * time.Second,
			},
		}
	}
	return &SentryErrorReporter{
		dsn:        trimmed,
		endpoint:   fmt.Sprintf("%s://%s/api/%s/envelope/", u.Scheme, u.Host, projectID),
		publicKey:  pubKey,
		env:        env,
		release:    release,
		httpClient: client,
	}
}

func (s *SentryErrorReporter) Enabled() bool { return true }

func (s *SentryErrorReporter) CaptureException(ctx context.Context, err error, tags map[string]string) {
	if err == nil {
		return
	}
	safeTags := make(map[string]string, len(tags))
	for k, v := range tags {
		if secretKeyRe.MatchString(k) {
			safeTags[k] = "[REDACTED]"
		} else {
			safeTags[k] = v
		}
	}
	eventID := fmt.Sprintf("%032x", time.Now().UnixNano())
	envHeader, _ := json.Marshal(map[string]any{
		"event_id": eventID,
		"dsn":      s.dsn,
		"sent_at":  time.Now().UTC().Format(time.RFC3339),
	})
	itemHeader, _ := json.Marshal(map[string]any{"type": "event"})
	payload, _ := json.Marshal(map[string]any{
		"event_id":    eventID,
		"timestamp":   time.Now().UTC().Format(time.RFC3339),
		"level":       "error",
		"platform":    "go",
		"environment": s.env,
		"release":     s.release,
		"message":     err.Error(),
		"tags":        safeTags,
	})

	var body bytes.Buffer
	body.Write(envHeader)
	body.WriteByte('\n')
	body.Write(itemHeader)
	body.WriteByte('\n')
	body.Write(payload)
	body.WriteByte('\n')

	req, reqErr := http.NewRequestWithContext(ctx, http.MethodPost, s.endpoint, &body)
	if reqErr != nil {
		return
	}
	req.Header.Set("Content-Type", "application/x-sentry-envelope")
	req.Header.Set("X-Sentry-Auth", fmt.Sprintf("Sentry sentry_version=7, sentry_key=%s, sentry_client=harbouros-go/1.0", s.publicKey))
	resp, doErr := s.httpClient.Do(req)
	if doErr != nil {
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
}

// MetricsRegistry tracks all 6 required Prometheus metric families without external deps.
type MetricsRegistry struct {
	httpRequestsTotal atomic.Int64
	http5xxTotal      atomic.Int64
	httpDurationMsSum atomic.Int64

	mu                   sync.RWMutex
	outboxPendingCount   int64
	outboxPendingMaxAgeS float64
	outboxDeadLetter     int64
	ledgerVerifyOK       int64
	ledgerCheckedTenants int64
	sseClientsByTenant   map[string]int64
	dbPoolTotal          int32
	dbPoolIdle           int32
	dbPoolAcquired       int32
	dbPoolMax            int32

	webhookMismatchTotal atomic.Int64
	reconDiscrepancies   atomic.Int64
	smsDailySent         atomic.Int64
	smsDailyCap          atomic.Int64
	smsAlert70Triggered  atomic.Int64
}

func NewMetricsRegistry() *MetricsRegistry {
	return &MetricsRegistry{
		ledgerVerifyOK:     1,
		sseClientsByTenant: make(map[string]int64),
	}
}

func (m *MetricsRegistry) RecordHTTPStatus(code int) {
	m.httpRequestsTotal.Add(1)
	if code >= 500 {
		m.http5xxTotal.Add(1)
	}
}

func (m *MetricsRegistry) RecordHTTPRequest(code int, duration time.Duration) {
	m.RecordHTTPStatus(code)
	if ms := duration.Milliseconds(); ms > 0 {
		m.httpDurationMsSum.Add(ms)
	}
}

func (m *MetricsRegistry) SetOutboxStats(pendingCount int64, maxAgeSeconds float64, deadLetterCount int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.outboxPendingCount = pendingCount
	m.outboxPendingMaxAgeS = maxAgeSeconds
	m.outboxDeadLetter = deadLetterCount
}

func (m *MetricsRegistry) SetLedgerVerify(ok bool, checkedTenants int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if ok {
		m.ledgerVerifyOK = 1
	} else {
		m.ledgerVerifyOK = 0
	}
	m.ledgerCheckedTenants = checkedTenants
}

func (m *MetricsRegistry) SetSSEClients(counts map[string]int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.sseClientsByTenant = make(map[string]int64, len(counts))
	for k, v := range counts {
		m.sseClientsByTenant[k] = v
	}
}

func (m *MetricsRegistry) SetDBPool(total, idle, acquired, maxConns int32) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.dbPoolTotal = total
	m.dbPoolIdle = idle
	m.dbPoolAcquired = acquired
	m.dbPoolMax = maxConns
}

func (m *MetricsRegistry) IncWebhookAmountMismatch() {
	m.webhookMismatchTotal.Add(1)
}

func (m *MetricsRegistry) SetReconciliationDiscrepancies(count int64) {
	m.reconDiscrepancies.Store(count)
}

func (m *MetricsRegistry) SetSMSQuota(sent, capVal int64) {
	m.smsDailySent.Store(sent)
	m.smsDailyCap.Store(capVal)
	if capVal > 0 && sent*100 >= capVal*70 {
		m.smsAlert70Triggered.Store(1)
	} else {
		m.smsAlert70Triggered.Store(0)
	}
}

type MetricsSnapshot struct {
	TotalRequests        int64
	HTTP5xxTotal         int64
	DurationMsSum        int64
	OutboxPendingCount   int64
	OutboxPendingMaxAgeS float64
	OutboxDeadLetter     int64
	LedgerVerifyOK       int64
	LedgerCheckedTenants int64
	DBPoolTotal          int32
	DBPoolIdle           int32
	DBPoolAcquired       int32
	DBPoolMax            int32
	TotalSSEClients      int64
	WebhookMismatchTotal int64
	ReconDiscrepancies   int64
	SMSDailySent         int64
	SMSDailyCap          int64
	SMSAlert70Triggered  int64
}

func (m *MetricsRegistry) Snapshot() MetricsSnapshot {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var sseTotal int64
	for _, c := range m.sseClientsByTenant {
		sseTotal += c
	}
	return MetricsSnapshot{
		TotalRequests:        m.httpRequestsTotal.Load(),
		HTTP5xxTotal:         m.http5xxTotal.Load(),
		DurationMsSum:        m.httpDurationMsSum.Load(),
		OutboxPendingCount:   m.outboxPendingCount,
		OutboxPendingMaxAgeS: m.outboxPendingMaxAgeS,
		OutboxDeadLetter:     m.outboxDeadLetter,
		LedgerVerifyOK:       m.ledgerVerifyOK,
		LedgerCheckedTenants: m.ledgerCheckedTenants,
		DBPoolTotal:          m.dbPoolTotal,
		DBPoolIdle:           m.dbPoolIdle,
		DBPoolAcquired:       m.dbPoolAcquired,
		DBPoolMax:            m.dbPoolMax,
		TotalSSEClients:      sseTotal,
		WebhookMismatchTotal: m.webhookMismatchTotal.Load(),
		ReconDiscrepancies:   m.reconDiscrepancies.Load(),
		SMSDailySent:         m.smsDailySent.Load(),
		SMSDailyCap:          m.smsDailyCap.Load(),
		SMSAlert70Triggered:  m.smsAlert70Triggered.Load(),
	}
}

func (m *MetricsRegistry) RenderPrometheus() string {
	m.mu.RLock()
	defer m.mu.RUnlock()

	totalReq := m.httpRequestsTotal.Load()
	err5xx := m.http5xxTotal.Load()
	var errRate float64
	if totalReq > 0 {
		errRate = float64(err5xx) / float64(totalReq)
	}
	var satRatio float64
	if m.dbPoolMax > 0 {
		satRatio = float64(m.dbPoolAcquired) / float64(m.dbPoolMax)
	}

	var b strings.Builder
	fmt.Fprintf(&b, "# HELP harbouros_outbox_pending_count Pending outbox events awaiting dispatch\n")
	fmt.Fprintf(&b, "# TYPE harbouros_outbox_pending_count gauge\n")
	fmt.Fprintf(&b, "harbouros_outbox_pending_count %d\n", m.outboxPendingCount)
	fmt.Fprintf(&b, "# HELP harbouros_outbox_pending_max_age_seconds Age in seconds of oldest pending outbox event\n")
	fmt.Fprintf(&b, "# TYPE harbouros_outbox_pending_max_age_seconds gauge\n")
	fmt.Fprintf(&b, "harbouros_outbox_pending_max_age_seconds %.2f\n", m.outboxPendingMaxAgeS)
	fmt.Fprintf(&b, "# HELP harbouros_outbox_dead_letter_count Dead-lettered outbox events\n")
	fmt.Fprintf(&b, "# TYPE harbouros_outbox_dead_letter_count gauge\n")
	fmt.Fprintf(&b, "harbouros_outbox_dead_letter_count %d\n", m.outboxDeadLetter)
	fmt.Fprintf(&b, "# HELP harbouros_ledger_verify_ok 1 when all tenants pass SHA-256 ledger chain verification else 0\n")
	fmt.Fprintf(&b, "# TYPE harbouros_ledger_verify_ok gauge\n")
	fmt.Fprintf(&b, "harbouros_ledger_verify_ok %d\n", m.ledgerVerifyOK)
	fmt.Fprintf(&b, "harbouros_ledger_verify_checked_tenants %d\n", m.ledgerCheckedTenants)
	fmt.Fprintf(&b, "# HELP harbouros_http_requests_total Total API requests served\n")
	fmt.Fprintf(&b, "# TYPE harbouros_http_requests_total counter\n")
	fmt.Fprintf(&b, "harbouros_http_requests_total %d\n", totalReq)
	fmt.Fprintf(&b, "# HELP harbouros_http_5xx_total Total API 5xx responses\n")
	fmt.Fprintf(&b, "# TYPE harbouros_http_5xx_total counter\n")
	fmt.Fprintf(&b, "harbouros_http_5xx_total %d\n", err5xx)
	fmt.Fprintf(&b, "harbouros_http_5xx_ratio %.6f\n", errRate)
	fmt.Fprintf(&b, "# HELP harbouros_http_request_duration_ms_sum Cumulative API request duration in milliseconds\n")
	fmt.Fprintf(&b, "# TYPE harbouros_http_request_duration_ms_sum counter\n")
	fmt.Fprintf(&b, "harbouros_http_request_duration_ms_sum %d\n", m.httpDurationMsSum.Load())
	fmt.Fprintf(&b, "# HELP harbouros_sse_clients_connected Connected SSE clients per tenant\n")
	fmt.Fprintf(&b, "# TYPE harbouros_sse_clients_connected gauge\n")

	tenants := make([]string, 0, len(m.sseClientsByTenant))
	for t := range m.sseClientsByTenant {
		tenants = append(tenants, t)
	}
	sort.Strings(tenants)
	for _, t := range tenants {
		safeT := strings.ReplaceAll(t, `"`, `\"`)
		fmt.Fprintf(&b, "harbouros_sse_clients_connected{tenant_id=\"%s\"} %d\n", safeT, m.sseClientsByTenant[t])
	}

	fmt.Fprintf(&b, "# HELP harbouros_db_pool_saturation_ratio Ratio of acquired to max DB connections\n")
	fmt.Fprintf(&b, "# TYPE harbouros_db_pool_saturation_ratio gauge\n")
	fmt.Fprintf(&b, "harbouros_db_pool_total_connections %d\n", m.dbPoolTotal)
	fmt.Fprintf(&b, "harbouros_db_pool_idle_connections %d\n", m.dbPoolIdle)
	fmt.Fprintf(&b, "harbouros_db_pool_max_connections %d\n", m.dbPoolMax)
	fmt.Fprintf(&b, "harbouros_db_pool_saturation_ratio %.4f\n", satRatio)
	fmt.Fprintf(&b, "# HELP harbouros_webhook_amount_mismatch_total Quarantined payment webhooks with amount mismatch\n")
	fmt.Fprintf(&b, "# TYPE harbouros_webhook_amount_mismatch_total counter\n")
	fmt.Fprintf(&b, "harbouros_webhook_amount_mismatch_total %d\n", m.webhookMismatchTotal.Load())
	fmt.Fprintf(&b, "# HELP harbouros_payment_reconciliation_discrepancies Active payment-to-ledger reconciliation discrepancies\n")
	fmt.Fprintf(&b, "# TYPE harbouros_payment_reconciliation_discrepancies gauge\n")
	fmt.Fprintf(&b, "harbouros_payment_reconciliation_discrepancies %d\n", m.reconDiscrepancies.Load())
	fmt.Fprintf(&b, "# HELP harbouros_sms_daily_sent OTP SMS sends recorded today (UTC)\n")
	fmt.Fprintf(&b, "# TYPE harbouros_sms_daily_sent gauge\n")
	fmt.Fprintf(&b, "harbouros_sms_daily_sent %d\n", m.smsDailySent.Load())
	fmt.Fprintf(&b, "# HELP harbouros_sms_daily_cap Configured global daily SMS hard cap\n")
	fmt.Fprintf(&b, "# TYPE harbouros_sms_daily_cap gauge\n")
	fmt.Fprintf(&b, "harbouros_sms_daily_cap %d\n", m.smsDailyCap.Load())
	fmt.Fprintf(&b, "# HELP harbouros_sms_quota_alert_70 1 when daily SMS utilization >= 70%%\n")
	fmt.Fprintf(&b, "# TYPE harbouros_sms_quota_alert_70 gauge\n")
	fmt.Fprintf(&b, "harbouros_sms_quota_alert_70 %d\n", m.smsAlert70Triggered.Load())
	return b.String()
}
