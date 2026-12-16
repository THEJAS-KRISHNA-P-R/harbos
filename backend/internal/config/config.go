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
	if env != "development" && env != "test" && env != "production" {
		return Config{}, fmt.Errorf("invalid APP_ENV/NODE_ENV %q: must be development, test, or production", env)
	}
	isProd := env == "production"

	portStr := get("PORT", "8080")
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 {
		return Config{}, fmt.Errorf("invalid PORT %q", portStr)
	}

	rlsMode := strings.ToLower(get("RLS_PLATFORM_MODE", "bypassrls"))
	if rlsMode != "bypassrls" && rlsMode != "owner" {
		return Config{}, fmt.Errorf("invalid RLS_PLATFORM_MODE %q: must be bypassrls or owner", rlsMode)
	}

	demoMode := false
	if raw := strings.ToLower(strings.TrimSpace(getenv("DEMO_MODE"))); raw != "" {
		demoMode = raw == "true" || raw == "1"
	}
	if isProd && demoMode {
		return Config{}, errors.New("DEMO_MODE=true is forbidden when APP_ENV/NODE_ENV=production")
	}

	otpDevEcho := false
	if raw := strings.ToLower(strings.TrimSpace(getenv("OTP_DEV_ECHO"))); raw != "" {
		otpDevEcho = raw == "true" || raw == "1"
	}
	if isProd && otpDevEcho {
		return Config{}, errors.New("OTP_DEV_ECHO=true is forbidden in production")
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
	}

	if err := validate(cfg); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

func validate(cfg Config) error {
	isProd := cfg.AppEnv == "production"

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
		if isProd && len(s.val) < 32 {
			return fmt.Errorf("%s must be at least 32 characters in production", s.name)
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
		if cfg.PaymentsProvider == "razorpay" && (cfg.RazorpayKeyID == "" || cfg.RazorpayKeySecret == "") {
			return errors.New("RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are required when PAYMENTS_PROVIDER=razorpay")
		}
		if cfg.WhatsAppProvider == "meta_cloud" || cfg.WhatsAppProvider == "whatsapp_cloud" {
			if !strings.HasPrefix(cfg.WhatsAppAPIBaseURL, "https://") {
				return errors.New("WHATSAPP_API_BASE_URL must use https:// in production")
			}
		}
	}
	if cfg.WhatsAppProvider == "meta_cloud" || cfg.WhatsAppProvider == "whatsapp_cloud" {
		if cfg.WhatsAppAccessToken == "" || cfg.WhatsAppPhoneNumberID == "" {
			return errors.New("WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID are required when WHATSAPP_PROVIDER=meta_cloud")
		}
	}
	return nil
}
