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
		"APP_ENV":                   "production",
		"PORT":                      "8080",
		"DATABASE_URL":              "postgres://harbour_app:pass1@10.0.0.1:5432/harbour",
		"DATABASE_PLATFORM_URL":     "postgres://harbour_platform:pass2@10.0.0.1:5432/harbour",
		"RLS_PLATFORM_MODE":         "owner",
		"JWT_SECRET":                strings.Repeat("a", 40),
		"QR_SIGNING_SECRET":         strings.Repeat("b", 40),
		"PAYMENTS_WEBHOOK_SECRET":   strings.Repeat("c", 40),
		"BANK_NODAL_WEBHOOK_SECRET": strings.Repeat("d", 40),
		"APP_ENCRYPTION_KEY":        strings.Repeat("e", 64),
		"SMS_PROVIDER":              "msg91",
		"MSG91_AUTH_KEY":            "msg91-live-key",
		"MSG91_OTP_TEMPLATE_ID":     "170717000001",
		"MSG91_LOT_SOLD_TEMPLATE_ID": "170717000002",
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

	// Secret reuse must fail
	reused := validProdEnv()
	reused["QR_SIGNING_SECRET"] = reused["JWT_SECRET"]
	if _, err := Parse(mapEnv(reused)); err == nil || !strings.Contains(err.Error(), "secret reuse") {
		t.Fatalf("expected secret reuse error, got %v", err)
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
}
