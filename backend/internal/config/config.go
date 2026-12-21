package config

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
)

// Config holds validated, fail-closed runtime settings for HarbourOS Go services.
type Config struct {
	AppEnv                   string // development | test | production
	Port                     int
	DatabaseURL              string // harbour_app (NOBYPASSRLS)
	PlatformDatabaseURL      string // harbour_platform
	ReadDatabaseURL          string // optional read replica
	RLSPlatformMode          string // bypassrls | owner
	DemoMode                 bool
	OTPDevEcho               bool
	JWTSecret                string
	QRSigningSecret          string
	PaymentsWebhookSecret    string
	BankNodalWebhookSecret   string
	AppEncryptionKey         string
	PaymentsProvider         string // local_test | razorpay
	RazorpayKeyID            string
	RazorpayKeySecret        string
	SMSProvider              string // console | msg91
	MSG91AuthKey             string
	MSG91SenderID            string
	MSG91OTPTemplateID       string
	MSG91LotSoldTemplateID   string
	MSG91PayoutTemplateID    string
	WhatsAppProvider         string // noop | console | meta_cloud
	WhatsAppAccessToken      string
	WhatsAppPhoneNumberID    string
	WhatsAppAPIBaseURL       string
	WhatsAppAPIVersion       string
	SentryDSN                string
	SentryEnvironment        string
	SentryRelease            string
	SSEHeartbeatSeconds      int
	DefaultTimezone          string
	StaticDir                string
	BankVerificationProvider string
	TrustProxy               int
	UnsoldSweepDryRun        bool
	AnchorKeyID              string
	AnchorEd25519PrivateKey  string
	AnchorEd25519PublicKey   string
	AnchorBucketURL          string
	AnchorSinkAuthToken      string
	AnchorWebhookURL         string
	AnchorWebhookSecret      string
	SMSDailyCap              int
	AuctionLeaseTTLSec       int
	AuctionLeaseHeartbeatSec int
}

func randomHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func Parse(getenv func(string) string) (Config, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	get := func(key, fallback string) string {
		if v := strings.TrimSpace(getenv(key)); v != "" {
			return v
		}
		return fallback
	}

	env := strings.ToLower(get("APP_ENV", get("NODE_ENV", "development")))
	if env != "development" && env != "test" && env != "staging" && env != "production" {
		return Config{}, fmt.Errorf("invalid APP_ENV/NODE_ENV %q: must be development, test, staging, or production", env)
	}
	isProd := env == "production" || env == "staging"

	portStr := get("PORT", "8080")
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 {
		return Config{}, fmt.Errorf("invalid PORT %q", portStr)
	}

	rlsMode := strings.ToLower(get("RLS_PLATFORM_MODE", "bypassrls"))
	if rlsMode != "bypassrls" && rlsMode != "owner" {
		return Config{}, fmt.Errorf("invalid RLS_PLATFORM_MODE %q: must be bypassrls or owner", rlsMode)
	}

	trustProxyStr := get("TRUST_PROXY", "0")
	trustProxy, err := strconv.Atoi(trustProxyStr)
	if err != nil || trustProxy < 0 || trustProxy > 20 {
		return Config{}, fmt.Errorf("invalid TRUST_PROXY %q: must be an integer between 0 and 20", trustProxyStr)
	}

	smsDailyCap := 0
	if raw := get("SMS_DAILY_CAP", ""); raw != "" {
		parsedCap, cErr := strconv.Atoi(raw)
		if cErr != nil || parsedCap <= 0 {
			return Config{}, fmt.Errorf("invalid SMS_DAILY_CAP %q: must be a positive integer", raw)
		}
		smsDailyCap = parsedCap
	} else if !isProd {
		smsDailyCap = 500
	}

	leaseTTLStr := get("AUCTION_LEASE_TTL_SEC", "90")
	leaseTTLSec, err := strconv.Atoi(leaseTTLStr)
	if err != nil || leaseTTLSec < 15 || leaseTTLSec > 3600 {
		return Config{}, fmt.Errorf("invalid AUCTION_LEASE_TTL_SEC %q: must be between 15 and 3600", leaseTTLStr)
	}
	heartbeatStr := get("AUCTION_LEASE_HEARTBEAT_SEC", "30")
	leaseHeartbeatSec, err := strconv.Atoi(heartbeatStr)
	if err != nil || leaseHeartbeatSec < 5 || leaseHeartbeatSec >= leaseTTLSec {
		return Config{}, fmt.Errorf("invalid AUCTION_LEASE_HEARTBEAT_SEC %q: must be >= 5 and < AUCTION_LEASE_TTL_SEC (%d)", heartbeatStr, leaseTTLSec)
	}

	demoMode := false
	if raw := strings.ToLower(strings.TrimSpace(getenv("DEMO_MODE"))); raw != "" {
		demoMode = raw == "true" || raw == "1"
	}
	if isProd && demoMode {
		return Config{}, errors.New("DEMO_MODE=true is forbidden when APP_ENV/NODE_ENV=production or staging")
	}

	otpDevEcho := false
	if raw := strings.ToLower(strings.TrimSpace(getenv("OTP_DEV_ECHO"))); raw != "" {
		otpDevEcho = raw == "true" || raw == "1"
	}
	if otpDevEcho && env != "development" && env != "test" {
		return Config{}, fmt.Errorf("OTP_DEV_ECHO=true is forbidden when APP_ENV=%s (allowed only in development or test)", env)
	}

	// Default dry-run=true so activating the fixed unsold-lot sweep never mutates live rows until explicitly opted in.
	unsoldSweepDryRun := true
	if raw := strings.ToLower(strings.TrimSpace(getenv("UNSOLD_SWEEP_DRY_RUN"))); raw != "" {
		unsoldSweepDryRun = raw == "true" || raw == "1"
	}

	jwtSecret := get("JWT_ACCESS_SECRET", get("JWT_SECRET", ""))
	qrSecret := get("QR_HMAC_SECRET", get("QR_SIGNING_SECRET", ""))
	paySecret := get("PAYMENTS_WEBHOOK_SECRET", "")
	nodalSecret := get("BANK_NODAL_WEBHOOK_SECRET", "")
	encKey := get("APP_ENCRYPTION_KEY", "")

	if !isProd {
		if jwtSecret == "" {
			jwtSecret = "dev-jwt-" + randomHex(24)
		}
		if qrSecret == "" {
			qrSecret = "dev-qr-" + randomHex(24)
		}
		if paySecret == "" {
			paySecret = "dev-pay-" + randomHex(24)
		}
		if nodalSecret == "" {
			nodalSecret = "dev-nodal-" + randomHex(24)
		}
		if encKey == "" {
			encKey = randomHex(32)
		}
	}

	dbURL := get("DATABASE_URL", "")
	platURL := get("DATABASE_PLATFORM_URL", get("PLATFORM_DATABASE_URL", ""))
	readURL := get("DATABASE_READ_URL", dbURL)

	paymentsProvider := strings.ToLower(get("PAYMENTS_PROVIDER", "local_test"))
	smsProvider := strings.ToLower(get("SMS_PROVIDER", "console"))
	bankVerifProvider := strings.ToLower(get("BANK_VERIFICATION_PROVIDER", "manual_only"))

	cfg := Config{
		AppEnv:                   env,
		Port:                     port,
		DatabaseURL:              dbURL,
		PlatformDatabaseURL:      platURL,
		ReadDatabaseURL:          readURL,
		RLSPlatformMode:          rlsMode,
		DemoMode:                 demoMode,
		OTPDevEcho:               otpDevEcho,
		JWTSecret:                jwtSecret,
		QRSigningSecret:          qrSecret,
		PaymentsWebhookSecret:    paySecret,
		BankNodalWebhookSecret:   nodalSecret,
		AppEncryptionKey:         encKey,
		PaymentsProvider:         paymentsProvider,
		RazorpayKeyID:            get("RAZORPAY_KEY_ID", ""),
		RazorpayKeySecret:        get("RAZORPAY_KEY_SECRET", ""),
		SMSProvider:              smsProvider,
		MSG91AuthKey:             get("MSG91_AUTH_KEY", ""),
		MSG91SenderID:            get("MSG91_SENDER_ID", "HARBOS"),
		MSG91OTPTemplateID:       get("MSG91_OTP_TEMPLATE_ID", ""),
		MSG91LotSoldTemplateID:   get("MSG91_LOT_SOLD_TEMPLATE_ID", ""),
		MSG91PayoutTemplateID:    get("MSG91_PAYOUT_READY_TEMPLATE_ID", ""),
		WhatsAppProvider:         strings.ToLower(get("WHATSAPP_PROVIDER", "noop")),
		WhatsAppAccessToken:      get("WHATSAPP_ACCESS_TOKEN", ""),
		WhatsAppPhoneNumberID:    get("WHATSAPP_PHONE_NUMBER_ID", ""),
		WhatsAppAPIBaseURL:       strings.TrimRight(get("WHATSAPP_API_BASE_URL", "https://graph.facebook.com"), "/"),
		WhatsAppAPIVersion:       get("WHATSAPP_API_VERSION", "v21.0"),
		SentryDSN:                get("SENTRY_DSN", ""),
		SentryEnvironment:        get("SENTRY_ENVIRONMENT", env),
		SentryRelease:            get("SENTRY_RELEASE", "harbouros-go@1.0.0"),
		SSEHeartbeatSeconds:      15,
		DefaultTimezone:          get("DEFAULT_TIMEZONE", "Asia/Kolkata"),
		StaticDir:                get("STATIC_DIR", "dist"),
		BankVerificationProvider: bankVerifProvider,
		TrustProxy:               trustProxy,
		UnsoldSweepDryRun:        unsoldSweepDryRun,
		AnchorKeyID:              get("ANCHOR_KEY_ID", "ed25519-primary"),
		AnchorEd25519PrivateKey:  get("ANCHOR_ED25519_PRIVATE_KEY", ""),
		AnchorEd25519PublicKey:   get("ANCHOR_ED25519_PUBLIC_KEY", ""),
		AnchorBucketURL:          strings.TrimRight(get("ANCHOR_BUCKET_URL", ""), "/"),
		AnchorSinkAuthToken:      get("ANCHOR_SINK_AUTH_TOKEN", ""),
		AnchorWebhookURL:         get("ANCHOR_WEBHOOK_URL", ""),
		AnchorWebhookSecret:      get("ANCHOR_WEBHOOK_SECRET", ""),
		SMSDailyCap:              smsDailyCap,
		AuctionLeaseTTLSec:       leaseTTLSec,
		AuctionLeaseHeartbeatSec: leaseHeartbeatSec,
	}

	if err := validate(cfg); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

func secretWeakReason(val string) string {
	lower := strings.ToLower(strings.TrimSpace(val))
	placeholders := []string{
		"changeme", "change-me", "replace_me", "replaceme", "replace-this",
		"placeholder", "example", "your_secret", "your-secret", "dummy",
		"test_secret", "test-secret", "default_secret", "default-secret",
		"todo", "xxxxxx", "00000000", "12345678",
	}
	for _, p := range placeholders {
		if strings.Contains(lower, p) {
			return fmt.Sprintf("contains placeholder substring %q", p)
		}
	}
	uniq := make(map[rune]struct{}, 16)
	var prev rune
	run := 0
	maxRun := 0
	for i, r := range val {
		uniq[r] = struct{}{}
		if i > 0 && r == prev {
			run++
		} else {
			prev = r
			run = 1
		}
		if run > maxRun {
			maxRun = run
		}
	}
	if len(uniq) < 8 {
		return fmt.Sprintf("low entropy (only %d unique characters; need >= 8)", len(uniq))
	}
	if maxRun >= 8 {
		return fmt.Sprintf("low entropy (repeated character run of length %d)", maxRun)
	}
	return ""
}

func validate(cfg Config) error {
	isProd := cfg.AppEnv == "production" || cfg.AppEnv == "staging"

	// Provider allowlists (always validated, never silently bypass unknown values)
	switch cfg.PaymentsProvider {
	case "local_test", "razorpay":
	default:
		return fmt.Errorf("invalid PAYMENTS_PROVIDER %q: must be local_test or razorpay", cfg.PaymentsProvider)
	}
	switch cfg.SMSProvider {
	case "console", "msg91":
	default:
		return fmt.Errorf("invalid SMS_PROVIDER %q: must be console or msg91", cfg.SMSProvider)
	}
	switch cfg.WhatsAppProvider {
	case "noop", "console", "meta_cloud", "whatsapp_cloud":
	default:
		return fmt.Errorf("invalid WHATSAPP_PROVIDER %q: must be noop, console, meta_cloud, or whatsapp_cloud", cfg.WhatsAppProvider)
	}
	switch cfg.BankVerificationProvider {
	case "manual_only", "razorpayx":
	default:
		return fmt.Errorf("invalid BANK_VERIFICATION_PROVIDER %q: must be manual_only or razorpayx", cfg.BankVerificationProvider)
	}

	// Distinct secret check (always enforced, even in test/prod)
	namedSecrets := []struct {
		name string
		val  string
	}{
		{"JWT_ACCESS_SECRET", cfg.JWTSecret},
		{"QR_HMAC_SECRET", cfg.QRSigningSecret},
		{"PAYMENTS_WEBHOOK_SECRET", cfg.PaymentsWebhookSecret},
		{"BANK_NODAL_WEBHOOK_SECRET", cfg.BankNodalWebhookSecret},
		{"APP_ENCRYPTION_KEY", cfg.AppEncryptionKey},
	}

	seen := make(map[string]string, len(namedSecrets))
	for _, s := range namedSecrets {
		if isProd {
			if len([]byte(s.val)) < 32 {
				return fmt.Errorf("%s must be at least 32 bytes in production", s.name)
			}
			if reason := secretWeakReason(s.val); reason != "" {
				return fmt.Errorf("%s rejected in production: %s", s.name, reason)
			}
		}
		if s.val != "" {
			if prev, exists := seen[s.val]; exists {
				return fmt.Errorf("secret reuse forbidden: %s and %s must be distinct values", prev, s.name)
			}
			seen[s.val] = s.name
		}
	}

	if isProd {
		if !strings.HasPrefix(cfg.DatabaseURL, "postgres://") && !strings.HasPrefix(cfg.DatabaseURL, "postgresql://") {
			return errors.New("DATABASE_URL must be a postgres:// or postgresql:// URI in production")
		}
		if !strings.HasPrefix(cfg.PlatformDatabaseURL, "postgres://") && !strings.HasPrefix(cfg.PlatformDatabaseURL, "postgresql://") {
			return errors.New("DATABASE_PLATFORM_URL must be a postgres:// or postgresql:// URI in production")
		}
		if cfg.DatabaseURL == cfg.PlatformDatabaseURL {
			return errors.New("DATABASE_URL (harbour_app) and DATABASE_PLATFORM_URL (harbour_platform) must be distinct in production")
		}
		if cfg.SMSDailyCap <= 0 {
			return errors.New("SMS_DAILY_CAP must be set to a positive integer in production and staging")
		}
		if cfg.SMSProvider == "console" {
			return errors.New("SMS_PROVIDER=console is forbidden in production (configure msg91)")
		}
		if cfg.SMSProvider == "msg91" {
			if cfg.MSG91AuthKey == "" || cfg.MSG91OTPTemplateID == "" || cfg.MSG91LotSoldTemplateID == "" || cfg.MSG91PayoutTemplateID == "" {
				return errors.New("MSG91_AUTH_KEY, MSG91_OTP_TEMPLATE_ID, MSG91_LOT_SOLD_TEMPLATE_ID, and MSG91_PAYOUT_READY_TEMPLATE_ID are required in production when SMS_PROVIDER=msg91")
			}
		}
		if cfg.PaymentsProvider == "local_test" {
			return errors.New("PAYMENTS_PROVIDER=local_test is forbidden in production (configure razorpay)")
		}
		if cfg.PaymentsProvider == "razorpay" {
			if cfg.RazorpayKeyID == "" || cfg.RazorpayKeySecret == "" {
				return errors.New("RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are required when PAYMENTS_PROVIDER=razorpay")
			}
			if strings.HasPrefix(strings.ToLower(cfg.RazorpayKeyID), "rzp_test_") {
				return errors.New("RAZORPAY_KEY_ID with rzp_test_ prefix is forbidden in production")
			}
		}
		if cfg.WhatsAppProvider == "console" {
			return errors.New("WHATSAPP_PROVIDER=console is forbidden in production (configure noop or meta_cloud)")
		}
		if cfg.WhatsAppProvider == "meta_cloud" || cfg.WhatsAppProvider == "whatsapp_cloud" {
			if !strings.HasPrefix(cfg.WhatsAppAPIBaseURL, "https://") {
				return errors.New("WHATSAPP_API_BASE_URL must use https:// in production")
			}
		}
		if cfg.AnchorBucketURL != "" && !strings.HasPrefix(cfg.AnchorBucketURL, "https://") && !strings.HasPrefix(cfg.AnchorBucketURL, "file://") {
			return errors.New("ANCHOR_BUCKET_URL must use https:// or file:// in production")
		}
		if cfg.AnchorWebhookURL != "" && !strings.HasPrefix(cfg.AnchorWebhookURL, "https://") {
			return errors.New("ANCHOR_WEBHOOK_URL must use https:// in production")
		}
	}
	if cfg.WhatsAppProvider == "meta_cloud" || cfg.WhatsAppProvider == "whatsapp_cloud" {
		if cfg.WhatsAppAccessToken == "" || cfg.WhatsAppPhoneNumberID == "" {
			return errors.New("WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID are required when WHATSAPP_PROVIDER=meta_cloud")
		}
	}
	return nil
}
