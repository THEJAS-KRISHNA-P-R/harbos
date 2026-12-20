package config

import (
	"strings"
	"testing"
)

func mapEnv(m map[string]string) func(string) string {
	return func(k string) string { return m[k] }
}

func validProdEnv() map[string]string {
	return map[string]string{
		"APP_ENV":                        "production",
		"PORT":                           "8080",
		"TRUST_PROXY":                    "1",
		"DATABASE_URL":                   "postgres://harbour_app:pass1@10.0.0.1:5432/harbour",
		"DATABASE_PLATFORM_URL":          "postgres://harbour_platform:pass2@10.0.0.1:5432/harbour",
		"RLS_PLATFORM_MODE":              "owner",
		"JWT_ACCESS_SECRET":              "k9X2mP7qR4sT8vW1yZ5bN3cF6hJ0dL9gA2eU4iO8",
		"QR_HMAC_SECRET":                 "m3B8nV5xC1zK7pQ2wE6rT9yU4iO0aS3dF7gH2jL5",
		"PAYMENTS_WEBHOOK_SECRET":        "p6Q1wE4rT7yU0iO3aS6dF9gH2jK5lZ8xC1vB4nM7",
		"BANK_NODAL_WEBHOOK_SECRET":      "t8Y3uI6oP9aS2dF5gH8jK1lZ4xC7vB0nM3qW6eR9",
		"APP_ENCRYPTION_KEY":             "v4C7xZ0lK3jH6gF9dS2aP5oI8uY1tR4eW7qN0mB3cV6xZ9lK2jH5gF8dS1aP4oI7",
		"PAYMENTS_PROVIDER":              "razorpay",
		"RAZORPAY_KEY_ID":                "rzp_live_9876543210",
		"RAZORPAY_KEY_SECRET":            "rzp_secret_live_value_here",
		"SMS_PROVIDER":                   "msg91",
		"MSG91_AUTH_KEY":                 "msg91-live-key",
		"MSG91_OTP_TEMPLATE_ID":          "170717000001",
		"MSG91_LOT_SOLD_TEMPLATE_ID":     "170717000002",
		"MSG91_PAYOUT_READY_TEMPLATE_ID": "170717000003",
	}
}

func TestParseProductionFailClosed(t *testing.T) {
	cfg, err := Parse(mapEnv(validProdEnv()))
	if err != nil {
		t.Fatalf("expected valid prod config, got %v", err)
	}
	if cfg.DemoMode {
		t.Fatalf("expected DemoMode=false in production")
	}
	if cfg.TrustProxy != 1 {
		t.Fatalf("expected TrustProxy=1, got %d", cfg.TrustProxy)
	}

	// Secret reuse must fail
	reused := validProdEnv()
	reused["QR_HMAC_SECRET"] = reused["JWT_ACCESS_SECRET"]
	if _, err := Parse(mapEnv(reused)); err == nil || !strings.Contains(err.Error(), "secret reuse") {
		t.Fatalf("expected secret reuse error, got %v", err)
	}

	// Low-entropy repeated-character secret must fail
	repeated := validProdEnv()
	repeated["JWT_ACCESS_SECRET"] = strings.Repeat("a", 40)
	if _, err := Parse(mapEnv(repeated)); err == nil || !strings.Contains(err.Error(), "low entropy") {
		t.Fatalf("expected low entropy error for repeated-char secret, got %v", err)
	}

	// Placeholder secret must fail
	placeholder := validProdEnv()
	placeholder["QR_HMAC_SECRET"] = "changeme-super-long-production-secret-999"
	if _, err := Parse(mapEnv(placeholder)); err == nil || !strings.Contains(err.Error(), "placeholder") {
		t.Fatalf("expected placeholder rejection error, got %v", err)
	}

	// DEMO_MODE=true in production must fail
	demoProd := validProdEnv()
	demoProd["DEMO_MODE"] = "true"
	if _, err := Parse(mapEnv(demoProd)); err == nil {
		t.Fatalf("expected DEMO_MODE=true in production to fail")
	}

	// Same DB role URI for app and platform must fail
	sameDB := validProdEnv()
	sameDB["DATABASE_PLATFORM_URL"] = sameDB["DATABASE_URL"]
	if _, err := Parse(mapEnv(sameDB)); err == nil {
		t.Fatalf("expected identical app and platform DB URLs to fail")
	}

	// Missing DLT template ID in production with MSG91 must fail
	missingTpl := validProdEnv()
	delete(missingTpl, "MSG91_LOT_SOLD_TEMPLATE_ID")
	if _, err := Parse(mapEnv(missingTpl)); err == nil {
		t.Fatalf("expected missing MSG91_LOT_SOLD_TEMPLATE_ID to fail in production")
	}

	// Console SMS, local_test payments, and console WhatsApp in production must fail
	consoleSMS := validProdEnv()
	consoleSMS["SMS_PROVIDER"] = "console"
	if _, err := Parse(mapEnv(consoleSMS)); err == nil {
		t.Fatalf("expected SMS_PROVIDER=console to fail in production")
	}
	localPay := validProdEnv()
	localPay["PAYMENTS_PROVIDER"] = "local_test"
	if _, err := Parse(mapEnv(localPay)); err == nil {
		t.Fatalf("expected PAYMENTS_PROVIDER=local_test to fail in production")
	}
	consoleWA := validProdEnv()
	consoleWA["WHATSAPP_PROVIDER"] = "console"
	if _, err := Parse(mapEnv(consoleWA)); err == nil {
		t.Fatalf("expected WHATSAPP_PROVIDER=console to fail in production")
	}

	// rzp_test_ key in production must fail
	testKey := validProdEnv()
	testKey["RAZORPAY_KEY_ID"] = "rzp_test_123456"
	if _, err := Parse(mapEnv(testKey)); err == nil || !strings.Contains(err.Error(), "rzp_test_") {
		t.Fatalf("expected rzp_test_ rejection in production, got %v", err)
	}

	// Unknown provider values must fail allowlist validation
	for key, val := range map[string]string{
		"PAYMENTS_PROVIDER":          "fake_pay",
		"SMS_PROVIDER":               "fake_sms",
		"WHATSAPP_PROVIDER":          "fake_wa",
		"BANK_VERIFICATION_PROVIDER": "fake_bank",
	} {
		bad := validProdEnv()
		bad[key] = val
		if _, err := Parse(mapEnv(bad)); err == nil {
			t.Fatalf("expected invalid %s=%s to fail allowlist check", key, val)
		}
	}
}

func TestParseTrustProxy(t *testing.T) {
	// Default is 0
	cfg, err := Parse(mapEnv(map[string]string{"APP_ENV": "test"}))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cfg.TrustProxy != 0 {
		t.Fatalf("expected default TrustProxy=0, got %d", cfg.TrustProxy)
	}

	// Valid positive hop counts
	for _, raw := range []string{"0", "1", "2", "5"} {
		if _, err := Parse(mapEnv(map[string]string{"APP_ENV": "test", "TRUST_PROXY": raw})); err != nil {
			t.Fatalf("expected TRUST_PROXY=%s to pass, got %v", raw, err)
		}
	}

	// Invalid values fail closed
	for _, raw := range []string{"-1", "abc", "25"} {
		if _, err := Parse(mapEnv(map[string]string{"APP_ENV": "test", "TRUST_PROXY": raw})); err == nil {
			t.Fatalf("expected TRUST_PROXY=%s to fail", raw)
		}
	}
}

func TestParseUnsoldSweepDryRunAndAnchorURLs(t *testing.T) {
	// Default MUST be true (fail-safe dry-run before enabling live carry-over mutation)
	cfg, err := Parse(mapEnv(map[string]string{"APP_ENV": "test"}))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !cfg.UnsoldSweepDryRun {
		t.Fatalf("expected UnsoldSweepDryRun to default to true")
	}

	// Explicit false disables dry-run
	cfgFalse, err := Parse(mapEnv(map[string]string{"APP_ENV": "test", "UNSOLD_SWEEP_DRY_RUN": "false"}))
	if err != nil {
		t.Fatalf("unexpected error parsing UNSOLD_SWEEP_DRY_RUN=false: %v", err)
	}
	if cfgFalse.UnsoldSweepDryRun {
		t.Fatalf("expected UnsoldSweepDryRun=false when explicitly disabled")
	}

	// Production accepts https:// and file:// anchor bucket URLs, rejects http://
	okHTTPS := validProdEnv()
	okHTTPS["ANCHOR_BUCKET_URL"] = "https://storage.googleapis.com/harbouros-anchors"
	okHTTPS["ANCHOR_WEBHOOK_URL"] = "https://hooks.example.com/anchors"
	if _, err := Parse(mapEnv(okHTTPS)); err != nil {
		t.Fatalf("expected https anchor URLs to pass in production, got %v", err)
	}

	okFile := validProdEnv()
	okFile["ANCHOR_BUCKET_URL"] = "file:///var/lib/harbouros/anchors"
	if _, err := Parse(mapEnv(okFile)); err != nil {
		t.Fatalf("expected file:// anchor bucket URL to pass in production, got %v", err)
	}

	badBucket := validProdEnv()
	badBucket["ANCHOR_BUCKET_URL"] = "http://insecure.example.com/anchors"
	if _, err := Parse(mapEnv(badBucket)); err == nil {
		t.Fatalf("expected http:// ANCHOR_BUCKET_URL to fail in production")
	}

	badHook := validProdEnv()
	badHook["ANCHOR_WEBHOOK_URL"] = "http://insecure.example.com/webhook"
	if _, err := Parse(mapEnv(badHook)); err == nil {
		t.Fatalf("expected http:// ANCHOR_WEBHOOK_URL to fail in production")
	}
}

