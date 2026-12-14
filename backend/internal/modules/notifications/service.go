package notifications

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/config"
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
		client = &http.Client{Timeout: 8 * time.Second}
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

type Service struct {
	Pools    *db.Pools
	Cfg      config.Config
	Provider Provider
	Now      func() time.Time
}

func NewService(pools *db.Pools, cfg config.Config, prov Provider) *Service {
	if prov == nil {
		if cfg.SMSProvider == "msg91" && cfg.MSG91AuthKey != "" {
			prov = &MSG91Provider{AuthKey: cfg.MSG91AuthKey}
		} else {
			prov = ConsoleProvider{}
		}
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
	var events []pendingEvent

	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT event_id, tenant_id, channel, recipient, template_code, payload_json, attempts
			FROM sync.outbox_events
			WHERE status = 'PENDING' AND next_attempt_at <= $1
			ORDER BY next_attempt_at ASC
			LIMIT $2
			FOR UPDATE SKIP LOCKED
		`, now, batchSize)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var e pendingEvent
			if err := rows.Scan(&e.eventID, &e.tenantID, &e.channel, &e.recipient, &e.templateCode, &e.payloadJSON, &e.attempts); err != nil {
				return err
			}
			events = append(events, e)
		}
		return rows.Err()
	})
	if err != nil {
		return sum, err
	}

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
			var dltID, senderID, tplLocale string
			var isUni bool
			lookupErr := s.Pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
				return tx.QueryRow(ctx, `
					SELECT dlt_template_id, sender_id, locale, is_unicode
					FROM core.notification_templates
					WHERE tenant_id = $1 AND template_code = $2 AND channel = $3 AND is_active = true
					ORDER BY CASE WHEN locale = $4 THEN 0 ELSE 1 END
					LIMIT 1
				`, ev.tenantID, ev.templateCode, ev.channel, locale).Scan(&dltID, &senderID, &tplLocale, &isUni)
			})
			if lookupErr != nil || strings.TrimSpace(dltID) == "" {
				deadLetterReason = fmt.Sprintf("UNKNOWN_TEMPLATE_CODE_DEAD_LETTER: no active DLT template for %s/%s (refusing OTP fallback)", ev.templateCode, ev.channel)
			} else {
				req = DispatchRequest{
					Mode:          "FLOW_API",
					Channel:       ev.channel,
					Recipient:     ev.recipient,
					TemplateCode:  ev.templateCode,
					DLTTemplateID: dltID,
					SenderID:      senderID,
					Locale:        tplLocale,
					IsUnicode:     isUni,
					Variables:     vars,
				}
			}
		}

		if deadLetterReason != "" {
			_ = s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
				_, err := tx.Exec(ctx, `
					UPDATE sync.outbox_events
					SET status = 'DEAD_LETTER', attempts = attempts + 1, last_error = $1
					WHERE event_id = $2
				`, deadLetterReason, ev.eventID)
				return err
			})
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
			_ = s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
				_, err := tx.Exec(ctx, `
					UPDATE sync.outbox_events
					SET status = $1, attempts = $2, last_error = $3, next_attempt_at = $4
					WHERE event_id = $5
				`, nextStatus, nextAttempts, sendErr.Error(), now.Add(backoff), ev.eventID)
				return err
			})
			continue
		}

		_ = s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
			_, err := tx.Exec(ctx, `
				UPDATE sync.outbox_events
				SET status = 'SENT', attempts = attempts + 1, sent_at = $1, provider_message_id = $2, last_error = NULL
				WHERE event_id = $3
			`, now, msgID, ev.eventID)
			return err
		})
		sum.Sent++
	}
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
		_ = tx.QueryRow(ctx, `SELECT count(*), MIN(created_at) FROM sync.outbox_events WHERE status = 'PENDING'`).Scan(&m.PendingCount, &oldestStr)
		if oldestStr != nil && *oldestStr != "" {
			if t, pErr := time.Parse(time.RFC3339Nano, *oldestStr); pErr == nil && now.After(t) {
				m.OldestPendingAgeSec = now.Sub(t).Seconds()
			}
		}
		return tx.QueryRow(ctx, `SELECT count(*) FROM sync.outbox_events WHERE status = 'DEAD_LETTER'`).Scan(&m.DeadLetterCount)
	})
	return m, err
}
