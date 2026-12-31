package notifications

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/config"
	"github.com/harbouros/backend/internal/crypto/pqc"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/modules/common"
)

// DispatchRequest is passed to the SMS/WhatsApp provider adapter.
// OTP messages strictly use Mode="OTP_API"; all other templates use Mode="FLOW_API" with explicit DLT TemplateID.
type DispatchRequest struct {
	Mode          string // "OTP_API" | "FLOW_API"
	Channel       string // "SMS" | "WHATSAPP"
	Recipient     string
	TemplateCode  string
	DLTTemplateID string
	SenderID      string
	Locale        string
	IsUnicode     bool
	Variables     map[string]any
}

type Provider interface {
	Send(ctx context.Context, req DispatchRequest) (providerMessageID string, err error)
}

type ConsoleProvider struct{}

func (ConsoleProvider) Send(_ context.Context, req DispatchRequest) (string, error) {
	return "console-" + req.Mode + "-" + common.NewID("msg")[4:12], nil
}

var defaultMSG91HTTPClient = &http.Client{
	Timeout: 8 * time.Second,
	Transport: &http.Transport{
		TLSClientConfig:     pqc.NewHybridTLSConfig(),
		MaxIdleConns:        64,
		MaxIdleConnsPerHost: 20,
		IdleConnTimeout:     90 * time.Second,
	},
}

type MSG91Provider struct {
	AuthKey    string
	HTTPClient *http.Client
}

func (p *MSG91Provider) Send(ctx context.Context, req DispatchRequest) (string, error) {
	if p.AuthKey == "" {
		return "", errors.New("MSG91_AUTH_KEY is not configured")
	}
	client := p.HTTPClient
	if client == nil {
		client = defaultMSG91HTTPClient
	}
	var endpoint string
	var body any
	if req.Mode == "OTP_API" {
		endpoint = "https://control.msg91.com/api/v5/otp"
		body = map[string]any{
			"template_id": req.DLTTemplateID,
			"mobile":      strings.TrimPrefix(req.Recipient, "+"),
			"otp":         req.Variables["otp"],
		}
	} else {
		endpoint = "https://control.msg91.com/api/v5/flow/"
		recipientObj := map[string]any{"mobiles": strings.TrimPrefix(req.Recipient, "+")}
		for k, v := range req.Variables {
			recipientObj[k] = v
		}
		unicodeFlag := 0
		if req.IsUnicode || req.Locale == "ml" {
			unicodeFlag = 1
		}
		body = map[string]any{
			"template_id": req.DLTTemplateID,
			"sender":      req.SenderID,
			"short_url":   "0",
			"unicode":     unicodeFlag,
			"recipients":  []any{recipientObj},
		}
	}
	raw, _ := json.Marshal(body)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		return "", err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("authkey", p.AuthKey)
	resp, err := client.Do(httpReq)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		return "", fmt.Errorf("MSG91 HTTP %d", resp.StatusCode)
	}
	return "msg91-" + common.NewID("m")[2:12], nil
}

// WhatsAppCloudProvider dispatches verified template messages over the Meta WhatsApp Business Cloud API.
type WhatsAppCloudProvider struct {
	AccessToken   string
	PhoneNumberID string
	APIBaseURL    string // e.g. https://graph.facebook.com
	APIVersion    string // e.g. v21.0
	HTTPClient    *http.Client
}

func (p *WhatsAppCloudProvider) Send(ctx context.Context, req DispatchRequest) (string, error) {
	if strings.TrimSpace(p.AccessToken) == "" || strings.TrimSpace(p.PhoneNumberID) == "" {
		return "", errors.New("WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID must be configured")
	}
	baseURL := strings.TrimRight(strings.TrimSpace(p.APIBaseURL), "/")
	if baseURL == "" {
		baseURL = "https://graph.facebook.com"
	}
	apiVer := strings.TrimSpace(p.APIVersion)
	if apiVer == "" {
		apiVer = "v21.0"
	}
	client := p.HTTPClient
	if client == nil {
		client = defaultMSG91HTTPClient
	}

	// Meta Cloud API expects E.164 digits without leading '+'.
	recipientDigits := strings.TrimPrefix(strings.TrimSpace(req.Recipient), "+")
	templateName := strings.ToLower(strings.TrimSpace(req.TemplateCode))
	if templateName == "" {
		templateName = strings.ToLower(strings.TrimSpace(req.DLTTemplateID))
	}
	langCode := "en"
	if strings.EqualFold(req.Locale, "ml") {
		langCode = "ml"
	}

	// Deterministic parameter ordering so template variable slots stay reproducible.
	keys := make([]string, 0, len(req.Variables))
	for k := range req.Variables {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	params := make([]map[string]any, 0, len(keys))
	for _, k := range keys {
		params = append(params, map[string]any{
			"type": "text",
			"text": fmt.Sprint(req.Variables[k]),
		})
	}

	templateObj := map[string]any{
		"name":     templateName,
		"language": map[string]string{"code": langCode},
	}
	if len(params) > 0 {
		templateObj["components"] = []map[string]any{
			{
				"type":       "body",
				"parameters": params,
			},
		}
	}

	payload := map[string]any{
		"messaging_product": "whatsapp",
		"recipient_type":    "individual",
		"to":                recipientDigits,
		"type":              "template",
		"template":          templateObj,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	endpoint := fmt.Sprintf("%s/%s/%s/messages", baseURL, apiVer, strings.TrimSpace(p.PhoneNumberID))
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		return "", err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+p.AccessToken)

	resp, err := client.Do(httpReq)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	respBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 16*1024))
	if resp.StatusCode >= 400 {
		return "", fmt.Errorf("WhatsApp Cloud API HTTP %d", resp.StatusCode)
	}

	var parsed struct {
		Messages []struct {
			ID string `json:"id"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(respBytes, &parsed); err == nil && len(parsed.Messages) > 0 && parsed.Messages[0].ID != "" {
		return parsed.Messages[0].ID, nil
	}
	return "wamid-" + common.NewID("wa")[3:13], nil
}

// RouterProvider routes outbox messages by channel (WHATSAPP vs SMS) to their dedicated providers.
type RouterProvider struct {
	SMS      Provider
	WhatsApp Provider
}

func (r *RouterProvider) Send(ctx context.Context, req DispatchRequest) (string, error) {
	if strings.EqualFold(req.Channel, "WHATSAPP") {
		if r.WhatsApp != nil {
			return r.WhatsApp.Send(ctx, req)
		}
		return ConsoleProvider{}.Send(ctx, req)
	}
	if r.SMS != nil {
		return r.SMS.Send(ctx, req)
	}
	return ConsoleProvider{}.Send(ctx, req)
}

type Service struct {
	Pools    *db.Pools
	Cfg      config.Config
	Provider Provider
	Now      func() time.Time
}

func NewService(pools *db.Pools, cfg config.Config, prov Provider) *Service {
	if prov == nil {
		var smsProv Provider = ConsoleProvider{}
		if cfg.SMSProvider == "msg91" && cfg.MSG91AuthKey != "" {
			smsProv = &MSG91Provider{AuthKey: cfg.MSG91AuthKey, HTTPClient: defaultMSG91HTTPClient}
		}
		var waProv Provider = ConsoleProvider{}
		if (cfg.WhatsAppProvider == "meta_cloud" || cfg.WhatsAppProvider == "whatsapp_cloud") &&
			cfg.WhatsAppAccessToken != "" && cfg.WhatsAppPhoneNumberID != "" {
			waProv = &WhatsAppCloudProvider{
				AccessToken:   cfg.WhatsAppAccessToken,
				PhoneNumberID: cfg.WhatsAppPhoneNumberID,
				APIBaseURL:    cfg.WhatsAppAPIBaseURL,
				APIVersion:    cfg.WhatsAppAPIVersion,
				HTTPClient:    defaultMSG91HTTPClient,
			}
		}
		prov = &RouterProvider{SMS: smsProv, WhatsApp: waProv}
	}
	return &Service{Pools: pools, Cfg: cfg, Provider: prov, Now: time.Now}
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

type TemplateView struct {
	TemplateID    string   `json:"templateId"`
	TenantID      string   `json:"tenantId"`
	TemplateCode  string   `json:"templateCode"`
	Channel       string   `json:"channel"`
	DLTTemplateID string   `json:"dltTemplateId"`
	SenderID      string   `json:"senderId"`
	Locale        string   `json:"locale"`
	IsUnicode     bool     `json:"isUnicode"`
	BodyTemplate  string   `json:"bodyTemplate"`
	Variables     []string `json:"variables"`
	IsActive      bool     `json:"isActive"`
}

type UpsertTemplateInput struct {
	TemplateCode  string   `json:"templateCode"`
	Channel       string   `json:"channel"`
	DLTTemplateID string   `json:"dltTemplateId"`
	SenderID      string   `json:"senderId"`
	Locale        string   `json:"locale"`
	IsUnicode     bool     `json:"isUnicode"`
	BodyTemplate  string   `json:"bodyTemplate"`
	Variables     []string `json:"variables"`
}

func (s *Service) UpsertTemplate(ctx context.Context, claims auth.SessionClaims, in UpsertTemplateInput) (TemplateView, error) {
	code := strings.ToUpper(strings.TrimSpace(in.TemplateCode))
	ch := strings.ToUpper(strings.TrimSpace(in.Channel))
	dltID := strings.TrimSpace(in.DLTTemplateID)
	sender := strings.TrimSpace(in.SenderID)
	locale := strings.ToLower(strings.TrimSpace(in.Locale))
	if code == "" || dltID == "" || strings.TrimSpace(in.BodyTemplate) == "" {
		return TemplateView{}, common.ErrBadRequest("INVALID_TEMPLATE", "templateCode, dltTemplateId, and bodyTemplate are required")
	}
	if ch != "SMS" && ch != "WHATSAPP" {
		return TemplateView{}, common.ErrBadRequest("INVALID_CHANNEL", "channel must be SMS or WHATSAPP")
	}
	if locale != "en" && locale != "ml" {
		locale = "en"
	}
	if sender == "" {
		sender = s.Cfg.MSG91SenderID
		if sender == "" {
			sender = "HRBROS"
		}
	}
	isUni := in.IsUnicode || locale == "ml"
	vars := in.Variables
	if vars == nil {
		vars = []string{}
	}
	varsJSON, _ := json.Marshal(vars)
	now := s.now().UTC()
	nowISO := common.NowUTCISO(now)
	var out TemplateView

	err := s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		id := common.NewID("tpl")
		// Deactivate any prior active template for same (tenant, code, channel, locale)
		_, _ = tx.Exec(ctx, `
			UPDATE core.notification_templates SET is_active = false, updated_at = $1
			WHERE tenant_id = $2 AND template_code = $3 AND channel = $4 AND locale = $5 AND is_active = true
		`, nowISO, claims.TenantID, code, ch, locale)

		if _, err := tx.Exec(ctx, `
			INSERT INTO core.notification_templates (
				template_id, tenant_id, template_code, channel, dlt_template_id, sender_id,
				locale, is_unicode, body_template, variables_json, is_active, created_at, updated_at
			) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true,$11,$11)
		`, id, claims.TenantID, code, ch, dltID, sender, locale, isUni, in.BodyTemplate, string(varsJSON), nowISO); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "NOTIFICATION_TEMPLATE_UPSERTED", "NOTIFICATION_TEMPLATE", id, map[string]any{
			"templateCode": code, "channel": ch, "locale": locale, "dltTemplateId": dltID,
		}, now); err != nil {
			return err
		}
		out = TemplateView{
			TemplateID: id, TenantID: claims.TenantID, TemplateCode: code, Channel: ch,
			DLTTemplateID: dltID, SenderID: sender, Locale: locale, IsUnicode: isUni,
			BodyTemplate: in.BodyTemplate, Variables: vars, IsActive: true,
		}
		return nil
	})
	return out, err
}

func (s *Service) ListTemplates(ctx context.Context, tenantID string) ([]TemplateView, error) {
	var out []TemplateView
	err := s.Pools.WithTenant(ctx, tenantID, true, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT template_id, tenant_id, template_code, channel, dlt_template_id, sender_id,
			       locale, is_unicode, body_template, variables_json, is_active
			FROM core.notification_templates
			WHERE tenant_id = $1 AND is_active = true
			ORDER BY template_code ASC, locale ASC
		`, tenantID)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var v TemplateView
			var varsRaw string
			if err := rows.Scan(&v.TemplateID, &v.TenantID, &v.TemplateCode, &v.Channel, &v.DLTTemplateID,
				&v.SenderID, &v.Locale, &v.IsUnicode, &v.BodyTemplate, &varsRaw, &v.IsActive); err != nil {
				return err
			}
			_ = json.Unmarshal([]byte(varsRaw), &v.Variables)
			out = append(out, v)
		}
		return rows.Err()
	})
	if out == nil {
		out = []TemplateView{}
	}
	return out, err
}

// Enqueue adds a notification event to sync.outbox_events inside a tenant transaction.
func (s *Service) Enqueue(ctx context.Context, tenantID, channel, recipient, templateCode string, payload map[string]any) (string, error) {
	now := s.now().UTC()
	raw, _ := json.Marshal(payload)
	eventID := common.NewID("out")
	err := s.Pools.WithTenant(ctx, tenantID, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			INSERT INTO sync.outbox_events (
				event_id, tenant_id, channel, recipient, template_code, payload_json,
				status, created_at, attempts, next_attempt_at
			) VALUES ($1,$2,$3,$4,$5,$6,'PENDING',$7,0,$8)
		`, eventID, tenantID, strings.ToUpper(channel), recipient, strings.ToUpper(strings.TrimSpace(templateCode)),
			string(raw), common.NowUTCISO(now), now)
		return err
	})
	return eventID, err
}

type DispatchSummary struct {
	Sent       int `json:"sent"`
	DeadLetter int `json:"deadLetter"`
	Retried    int `json:"retried"`
}

// DispatchPending processes pending outbox events:
// - OTP_LOGIN uses OTP_API exclusively.
// - All other template codes resolve their registered DLT template and use FLOW_API.
// - Unknown template codes go straight to DEAD_LETTER and are NEVER sent via the OTP template!
func (s *Service) DispatchPending(ctx context.Context, batchSize int) (DispatchSummary, error) {
	if batchSize <= 0 {
		batchSize = 25
	}
	now := s.now().UTC()
	var sum DispatchSummary

	type pendingEvent struct {
		eventID      string
		tenantID     string
		channel      string
		recipient    string
		templateCode string
		payloadJSON  string
		attempts     int
	}
	type tplRecord struct {
		dltID     string
		senderID  string
		locale    string
		isUnicode bool
	}
	type tplKey struct {
		tenantID     string
		templateCode string
		channel      string
		locale       string
	}
	var events []pendingEvent
	tplExact := map[tplKey]tplRecord{}
	tplFallback := map[tplKey]tplRecord{}

	// Transaction 1: Claim batch with SKIP LOCKED + short lease (prevents concurrent worker duplicate sends)
	// and prefetch all matching active templates in a single query.
	leaseUntil := now.Add(2 * time.Minute)
	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			WITH claimed AS (
				SELECT event_id
				FROM sync.outbox_events
				WHERE status = 'PENDING' AND next_attempt_at <= $1
				ORDER BY next_attempt_at ASC
				LIMIT $2
				FOR UPDATE SKIP LOCKED
			)
			UPDATE sync.outbox_events o
			SET next_attempt_at = $3
			FROM claimed c
			WHERE o.event_id = c.event_id
			RETURNING o.event_id, o.tenant_id, o.channel, o.recipient, o.template_code, o.payload_json, o.attempts
		`, now, batchSize, leaseUntil)
		if err != nil {
			return err
		}
		tenantSet := make(map[string]struct{})
		for rows.Next() {
			var e pendingEvent
			if err := rows.Scan(&e.eventID, &e.tenantID, &e.channel, &e.recipient, &e.templateCode, &e.payloadJSON, &e.attempts); err != nil {
				rows.Close()
				return err
			}
			events = append(events, e)
			if e.templateCode != "OTP_LOGIN" && e.templateCode != "AUTH_OTP" {
				tenantSet[e.tenantID] = struct{}{}
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		if len(tenantSet) == 0 {
			return nil
		}
		tenantIDs := make([]string, 0, len(tenantSet))
		for tid := range tenantSet {
			tenantIDs = append(tenantIDs, tid)
		}
		tRows, err := tx.Query(ctx, `
			SELECT tenant_id, template_code, channel, locale, dlt_template_id, sender_id, is_unicode
			FROM core.notification_templates
			WHERE tenant_id = ANY($1::text[]) AND is_active = true
		`, tenantIDs)
		if err != nil {
			return err
		}
		defer tRows.Close()
		for tRows.Next() {
			var tid, code, ch, loc string
			var rec tplRecord
			if err := tRows.Scan(&tid, &code, &ch, &loc, &rec.dltID, &rec.senderID, &rec.isUnicode); err != nil {
				return err
			}
			rec.locale = loc
			tplExact[tplKey{tid, code, ch, loc}] = rec
			fbKey := tplKey{tid, code, ch, ""}
			if _, exists := tplFallback[fbKey]; !exists {
				tplFallback[fbKey] = rec
			}
		}
		return tRows.Err()
	})
	if err != nil || len(events) == 0 {
		return sum, err
	}

	var sentIDs, sentMsgIDs []string
	var dlIDs, dlErrors []string
	var retryIDs, retryStatuses, retryErrors []string
	var retryAttempts []int32
	var retryNextAt []time.Time

	for _, ev := range events {
		vars := map[string]any{}
		_ = json.Unmarshal([]byte(ev.payloadJSON), &vars)
		locale := "en"
		if l, ok := vars["locale"].(string); ok && (l == "ml" || l == "en") {
			locale = l
		}

		var req DispatchRequest
		var deadLetterReason string

		if ev.templateCode == "OTP_LOGIN" || ev.templateCode == "AUTH_OTP" {
			dltID := s.Cfg.MSG91OTPTemplateID
			if dltID == "" {
				dltID = "DEFAULT_OTP_DLT"
			}
			req = DispatchRequest{
				Mode:          "OTP_API",
				Channel:       ev.channel,
				Recipient:     ev.recipient,
				TemplateCode:  ev.templateCode,
				DLTTemplateID: dltID,
				SenderID:      s.Cfg.MSG91SenderID,
				Locale:        locale,
				Variables:     vars,
			}
		} else {
			// Must resolve an explicit registered template in core.notification_templates; NEVER fall back to OTP template!
			rec, ok := tplExact[tplKey{ev.tenantID, ev.templateCode, ev.channel, locale}]
			if !ok {
				rec, ok = tplFallback[tplKey{ev.tenantID, ev.templateCode, ev.channel, ""}]
			}
			if !ok || strings.TrimSpace(rec.dltID) == "" {
				deadLetterReason = fmt.Sprintf("UNKNOWN_TEMPLATE_CODE_DEAD_LETTER: no active DLT template for %s/%s (refusing OTP fallback)", ev.templateCode, ev.channel)
			} else {
				req = DispatchRequest{
					Mode:          "FLOW_API",
					Channel:       ev.channel,
					Recipient:     ev.recipient,
					TemplateCode:  ev.templateCode,
					DLTTemplateID: rec.dltID,
					SenderID:      rec.senderID,
					Locale:        rec.locale,
					IsUnicode:     rec.isUnicode,
					Variables:     vars,
				}
			}
		}

		if deadLetterReason != "" {
			dlIDs = append(dlIDs, ev.eventID)
			dlErrors = append(dlErrors, deadLetterReason)
			sum.DeadLetter++
			continue
		}

		msgID, sendErr := s.Provider.Send(ctx, req)
		if sendErr != nil {
			nextAttempts := ev.attempts + 1
			nextStatus := "PENDING"
			if nextAttempts >= 5 {
				nextStatus = "DEAD_LETTER"
				sum.DeadLetter++
			} else {
				sum.Retried++
			}
			backoff := time.Duration(1<<min(nextAttempts, 5)) * 10 * time.Second
			retryIDs = append(retryIDs, ev.eventID)
			retryStatuses = append(retryStatuses, nextStatus)
			retryAttempts = append(retryAttempts, int32(nextAttempts))
			retryErrors = append(retryErrors, sendErr.Error())
			retryNextAt = append(retryNextAt, now.Add(backoff))
			continue
		}

		sentIDs = append(sentIDs, ev.eventID)
		sentMsgIDs = append(sentMsgIDs, msgID)
		sum.Sent++
	}

	// Transaction 2: Batch-commit all final delivery states in a single round trip per outcome bucket.
	_ = s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		if len(sentIDs) > 0 {
			if _, err := tx.Exec(ctx, `
				UPDATE sync.outbox_events AS o
				SET status = 'SENT', attempts = o.attempts + 1, sent_at = $1,
				    provider_message_id = u.msg_id, last_error = NULL
				FROM unnest($2::text[], $3::text[]) AS u(event_id, msg_id)
				WHERE o.event_id = u.event_id
			`, now, sentIDs, sentMsgIDs); err != nil {
				return err
			}
		}
		if len(dlIDs) > 0 {
			if _, err := tx.Exec(ctx, `
				UPDATE sync.outbox_events AS o
				SET status = 'DEAD_LETTER', attempts = o.attempts + 1, last_error = u.err_msg
				FROM unnest($1::text[], $2::text[]) AS u(event_id, err_msg)
				WHERE o.event_id = u.event_id
			`, dlIDs, dlErrors); err != nil {
				return err
			}
		}
		if len(retryIDs) > 0 {
			if _, err := tx.Exec(ctx, `
				UPDATE sync.outbox_events AS o
				SET status = u.st, attempts = u.att, last_error = u.err_msg, next_attempt_at = u.next_at
				FROM unnest($1::text[], $2::text[], $3::int[], $4::text[], $5::timestamptz[])
				  AS u(event_id, st, att, err_msg, next_at)
				WHERE o.event_id = u.event_id
			`, retryIDs, retryStatuses, retryAttempts, retryErrors, retryNextAt); err != nil {
				return err
			}
		}
		return nil
	})
	return sum, nil
}

type OutboxMetrics struct {
	PendingCount        int64
	OldestPendingAgeSec float64
	DeadLetterCount     int64
}

func (s *Service) GetOutboxMetrics(ctx context.Context) (OutboxMetrics, error) {
	var m OutboxMetrics
	now := s.now().UTC()
	err := s.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
		var oldestStr *string
		if err := tx.QueryRow(ctx, `
			SELECT
				count(*) FILTER (WHERE status = 'PENDING'),
				MIN(created_at) FILTER (WHERE status = 'PENDING'),
				count(*) FILTER (WHERE status = 'DEAD_LETTER')
			FROM sync.outbox_events
			WHERE status IN ('PENDING', 'DEAD_LETTER')
		`).Scan(&m.PendingCount, &oldestStr, &m.DeadLetterCount); err != nil {
			return err
		}
		if oldestStr != nil && *oldestStr != "" {
			if t, pErr := time.Parse(time.RFC3339Nano, *oldestStr); pErr == nil && now.After(t) {
				m.OldestPendingAgeSec = now.Sub(t).Seconds()
			}
		}
		return nil
	})
	return m, err
}
