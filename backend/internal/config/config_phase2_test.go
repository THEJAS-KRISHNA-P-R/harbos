package config

import (
	"testing"
)

func baseProdEnv() map[string]string {
	return map[string]string{
		"APP_ENV":                   "production",
		"DATABASE_URL":              "postgresql://harbour_app:pw@db:5432/harbouros?sslmode=require",
		"DATABASE_PLATFORM_URL":     "postgresql://harbour_platform:pw@db:5432/harbouros?sslmode=require",
		"JWT_ACCESS_SECRET":         "9f8e7d6c5b4a39281726354453627180abcdef1234567890",
		"QR_HMAC_SECRET":            "1a2b3c4d5e6f708192a3b4c5d6e7f809fedcba0987654321",
		"PAYMENTS_WEBHOOK_SECRET":   "q1w2e3r4t5y6u7i8o9p0a1s2d3f4g5h6j7k8l9z0x1c2v3b4",
		"BANK_NODAL_WEBHOOK_SECRET": "z9x8c7v6b5n4m3l2k1j0h9g8f7d6s5a4p3o2i1u0y9t8r7e6",
		"APP_ENCRYPTION_KEY":        "m1n2b3v4c5x6z7l8k9j0h1g2f3d4s5a6q7w8e9r0t1y2u3i4",
		"PAYMENTS_PROVIDER":         "razorpay",
		"RAZORPAY_KEY_ID":           "rzp_live_valid_key",
		"RAZORPAY_KEY_SECRET":       "rzp_live_secret_valid",
		"SMS_PROVIDER":              "msg91",
		"MSG91_AUTH_KEY":            "msg91_live_auth",
		"MSG91_OTP_TEMPLATE_ID":     "tpl_otp_1",
		"MSG91_LOT_SOLD_TEMPLATE_ID": "tpl_sold_1",
		"MSG91_PAYOUT_READY_TEMPLATE_ID": "tpl_pay_1",
		"SMS_DAILY_CAP":             "1000",
	}
}

func envLookup(m map[string]string) func(string) string {
	return func(k string) string { return m[k] }
}

func TestPhase2ConfigStagingTreatedAsProdAndDefaults(t *testing.T) {
	// Valid prod config succeeds with lease defaults 90/30
	cfg, err := Parse(envLookup(baseProdEnv()))
	if err != nil {
		t.Fatalf("expected valid prod config, got %v", err)
	}
	if cfg.SMSDailyCap != 1000 || cfg.AuctionLeaseTTLSec != 90 || cfg.AuctionLeaseHeartbeatSec != 30 {
		t.Fatalf("unexpected phase2 fields: cap=%d ttl=%d hb=%d", cfg.SMSDailyCap, cfg.AuctionLeaseTTLSec, cfg.AuctionLeaseHeartbeatSec)
	}

	// Staging rejects missing SMS_DAILY_CAP
	st := baseProdEnv()
	st["APP_ENV"] = "staging"
	delete(st, "SMS_DAILY_CAP")
	if _, err := Parse(envLookup(st)); err == nil {
		t.Fatal("staging must require SMS_DAILY_CAP > 0")
	}

	// Staging rejects OTP_DEV_ECHO=true
	st2 := baseProdEnv()
	st2["APP_ENV"] = "staging"
	st2["OTP_DEV_ECHO"] = "true"
	if _, err := Parse(envLookup(st2)); err == nil {
		t.Fatal("staging must reject OTP_DEV_ECHO=true")
	}

	// Production rejects OTP_DEV_ECHO=true
	pr := baseProdEnv()
	pr["OTP_DEV_ECHO"] = "true"
	if _, err := Parse(envLookup(pr)); err == nil {
		t.Fatal("production must reject OTP_DEV_ECHO=true")
	}

	// Staging rejects DEMO_MODE=true
	st3 := baseProdEnv()
	st3["APP_ENV"] = "staging"
	st3["DEMO_MODE"] = "true"
	if _, err := Parse(envLookup(st3)); err == nil {
		t.Fatal("staging must reject DEMO_MODE=true")
	}

	// Lease TTL/heartbeat bounds
	badTTL := baseProdEnv()
	badTTL["AUCTION_LEASE_TTL_SEC"] = "10"
	if _, err := Parse(envLookup(badTTL)); err == nil {
		t.Fatal("expected error for AUCTION_LEASE_TTL_SEC < 15")
	}
	badHB := baseProdEnv()
	badHB["AUCTION_LEASE_TTL_SEC"] = "60"
	badHB["AUCTION_LEASE_HEARTBEAT_SEC"] = "60"
	if _, err := Parse(envLookup(badHB)); err == nil {
		t.Fatal("expected error for AUCTION_LEASE_HEARTBEAT_SEC >= TTL")
	}

	// Dev defaults allow SMS_DAILY_CAP=500 and OTP_DEV_ECHO=true
	devCfg, err := Parse(envLookup(map[string]string{
		"APP_ENV":      "development",
		"OTP_DEV_ECHO": "true",
	}))
	if err != nil {
		t.Fatalf("dev config failed: %v", err)
	}
	if devCfg.SMSDailyCap != 500 || !devCfg.OTPDevEcho {
		t.Fatalf("unexpected dev defaults: cap=%d echo=%v", devCfg.SMSDailyCap, devCfg.OTPDevEcho)
	}
}
