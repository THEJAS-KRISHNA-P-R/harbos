package notifications_test

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/harbouros/backend/internal/modules/notifications"
	"github.com/harbouros/backend/internal/testkit"
)

type stubProvider struct {
	mu      sync.Mutex
	fail    bool
	calls   []notifications.DispatchRequest
}

func (p *stubProvider) Send(_ context.Context, req notifications.DispatchRequest) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.calls = append(p.calls, req)
	if p.fail {
		return "", errors.New("upstream 503")
	}
	return "msg-ok-1", nil
}

func TestNotificationsDLTRoutingDeadLetterAndRetryMetrics(t *testing.T) {
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("notif-harbour", "NFH")
	ctx := context.Background()

	prov := &stubProvider{}
	env.Notifications.Provider = prov

	// Upsert Malayalam Unicode DLT template
	tpl, err := env.Notifications.UpsertTemplate(ctx, h.AdminClaims, notifications.UpsertTemplateInput{
		TemplateCode: "LOT_SOLD", Channel: "SMS", DLTTemplateID: "1707169000000099",
		SenderID: "HARBOS", Locale: "ml", IsUnicode: true,
		BodyTemplate: "ലോട്ട് {#var1#} വിറ്റു", Variables: []string{"lotCode"},
	})
	if err != nil || !tpl.IsUnicode || tpl.Locale != "ml" {
		t.Fatalf("UpsertTemplate failed: err=%v tpl=%+v", err, tpl)
	}
	list, err := env.Notifications.ListTemplates(ctx, h.Tenant.TenantID)
	if err != nil || len(list) != 1 {
		t.Fatalf("ListTemplates failed: err=%v len=%d", err, len(list))
	}

	// Enqueue 3 events: OTP_LOGIN (OTP_API), LOT_SOLD (FLOW_API), UNKNOWN_CODE (strict DEAD_LETTER)
	if _, err := env.Notifications.Enqueue(ctx, h.Tenant.TenantID, "SMS", "+919820000001", "OTP_LOGIN", map[string]any{"otp": "123456"}); err != nil {
		t.Fatal(err)
	}
	if _, err := env.Notifications.Enqueue(ctx, h.Tenant.TenantID, "SMS", "+919820000001", "LOT_SOLD", map[string]any{"locale": "ml", "lotCode": "LOT-01"}); err != nil {
		t.Fatal(err)
	}
	if _, err := env.Notifications.Enqueue(ctx, h.Tenant.TenantID, "SMS", "+919820000001", "UNREGISTERED_EVENT", map[string]any{}); err != nil {
		t.Fatal(err)
	}

	sum, err := env.Notifications.DispatchPending(ctx, 20)
	if err != nil || sum.Sent != 2 || sum.DeadLetter != 1 {
		t.Fatalf("expected Sent=2 DeadLetter=1, got err=%v sum=%+v", err, sum)
	}
	if len(prov.calls) != 2 || prov.calls[0].Mode != "OTP_API" || prov.calls[1].Mode != "FLOW_API" || prov.calls[1].DLTTemplateID != "1707169000000099" || !prov.calls[1].IsUnicode {
		t.Fatalf("unexpected provider routing: %+v", prov.calls)
	}

	// Simulate transient provider failure -> stays PENDING for retry and appears in OutboxMetrics
	prov.fail = true
	if _, err := env.Notifications.Enqueue(ctx, h.Tenant.TenantID, "SMS", "+919820000001", "OTP_LOGIN", map[string]any{"otp": "654321"}); err != nil {
		t.Fatal(err)
	}
	env.Clock.Advance(30 * time.Second)
	sum2, err := env.Notifications.DispatchPending(ctx, 10)
	if err != nil || sum2.Retried != 1 {
		t.Fatalf("expected Retried=1 on provider error, got err=%v sum=%+v", err, sum2)
	}
	m, err := env.Notifications.GetOutboxMetrics(ctx)
	if err != nil || m.DeadLetterCount != 1 || m.PendingCount != 1 {
		t.Fatalf("expected DeadLetterCount=1 PendingCount=1, got err=%v m=%+v", err, m)
	}
}
