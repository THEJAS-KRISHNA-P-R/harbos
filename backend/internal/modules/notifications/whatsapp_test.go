package notifications_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/harbouros/backend/internal/modules/notifications"
)

func TestWhatsAppCloudProviderSendsMetaGraphTemplatePayload(t *testing.T) {
	var gotPath string
	var gotAuth string
	var gotBody map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		if err := json.NewDecoder(r.Body).Decode(&gotBody); err != nil {
			t.Errorf("decode body: %v", err)
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"messaging_product":"whatsapp","messages":[{"id":"wamid.HBgMOTE5ODc2NTQzMjEw"}]}`))
	}))
	defer srv.Close()

	prov := &notifications.WhatsAppCloudProvider{
		AccessToken:   "test-meta-token",
		PhoneNumberID: "1234567890",
		APIBaseURL:    srv.URL,
		APIVersion:    "v21.0",
		HTTPClient:    srv.Client(),
	}

	msgID, err := prov.Send(context.Background(), notifications.DispatchRequest{
		Mode:         "FLOW_API",
		Channel:      "WHATSAPP",
		Recipient:    "+919876543210",
		TemplateCode: "LOT_SOLD_ALERT",
		Locale:       "ml",
		Variables: map[string]any{
			"lotCode": "LOT-042",
			"amount":  "14500.00",
		},
	})
	if err != nil {
		t.Fatalf("WhatsAppCloudProvider.Send: %v", err)
	}
	if msgID != "wamid.HBgMOTE5ODc2NTQzMjEw" {
		t.Fatalf("unexpected msgID: %q", msgID)
	}
	if gotPath != "/v21.0/1234567890/messages" {
		t.Fatalf("unexpected Meta Graph path: %q", gotPath)
	}
	if gotAuth != "Bearer test-meta-token" {
		t.Fatalf("unexpected Authorization header: %q", gotAuth)
	}
	if gotBody["messaging_product"] != "whatsapp" || gotBody["to"] != "919876543210" {
		t.Fatalf("unexpected body: %+v", gotBody)
	}
}

func TestWhatsAppCloudProviderPropagatesHTTPErrors(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error":{"message":"rate limit"}}`))
	}))
	defer srv.Close()

	prov := &notifications.WhatsAppCloudProvider{
		AccessToken:   "test-meta-token",
		PhoneNumberID: "1234567890",
		APIBaseURL:    srv.URL,
		HTTPClient:    srv.Client(),
	}
	_, err := prov.Send(context.Background(), notifications.DispatchRequest{
		Channel:      "WHATSAPP",
		Recipient:    "+919876543210",
		TemplateCode: "PAYOUT_READY",
	})
	if err == nil || !strings.Contains(err.Error(), "429") {
		t.Fatalf("expected HTTP 429 error, got %v", err)
	}
}

type waChannelStubProvider struct {
	prefix string
	calls  int
}

func (s *waChannelStubProvider) Send(_ context.Context, _ notifications.DispatchRequest) (string, error) {
	s.calls++
	return s.prefix, nil
}

func TestRouterProviderDispatchesByChannel(t *testing.T) {
	sms := &waChannelStubProvider{prefix: "sms-ok"}
	wa := &waChannelStubProvider{prefix: "wa-ok"}
	router := &notifications.RouterProvider{SMS: sms, WhatsApp: wa}

	id1, err := router.Send(context.Background(), notifications.DispatchRequest{Channel: "SMS"})
	if err != nil || id1 != "sms-ok" || sms.calls != 1 || wa.calls != 0 {
		t.Fatalf("expected SMS dispatch, got id=%q err=%v sms=%d wa=%d", id1, err, sms.calls, wa.calls)
	}
	id2, err := router.Send(context.Background(), notifications.DispatchRequest{Channel: "WHATSAPP"})
	if err != nil || id2 != "wa-ok" || sms.calls != 1 || wa.calls != 1 {
		t.Fatalf("expected WHATSAPP dispatch, got id=%q err=%v sms=%d wa=%d", id2, err, sms.calls, wa.calls)
	}
}
