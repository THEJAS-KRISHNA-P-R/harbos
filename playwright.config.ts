import { defineConfig, devices } from '@playwright/test';

const useExternalPostgres = Boolean(process.env.DATABASE_URL && process.env.DATABASE_PLATFORM_URL);

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 30_000,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  use: {
    baseURL: `http://127.0.0.1:${process.env.PORT ?? '3000'}`,
    trace: 'off',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
          ? {
              launchOptions: {
                executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
              },
            }
          : {}),
      },
    },
  ],
  webServer: {
    command: useExternalPostgres ? 'backend/bin/harbouros-api' : 'npx tsx server.ts',
    url: `http://127.0.0.1:${process.env.PORT ?? '3000'}/healthz`,
    reuseExistingServer: !process.env.CI,
    timeout: 90_000,
    env: useExternalPostgres
      ? {
          APP_ENV: 'development',
          PORT: process.env.PORT ?? '3000',
          STATIC_DIR: process.env.STATIC_DIR ?? 'dist',
          DATABASE_URL: process.env.DATABASE_URL ?? '',
          DATABASE_PLATFORM_URL: process.env.DATABASE_PLATFORM_URL ?? '',
          OTP_DEV_ECHO: 'true',
          DEMO_MODE: 'true',
          SMS_PROVIDER: 'console',
          PAYMENTS_PROVIDER: 'local_test',
        }
      : {
          NODE_ENV: 'development',
          PORT: process.env.PORT ?? '3000',
          OTP_DEV_ECHO: 'true',
          DEMO_MODE: 'true',
        },
  },
});
