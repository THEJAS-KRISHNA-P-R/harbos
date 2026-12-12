export interface ErrorReportContext {
  readonly service?: string | undefined;
  readonly requestId?: string | undefined;
  readonly method?: string | undefined;
  readonly path?: string | undefined;
  readonly statusCode?: number | undefined;
  readonly tenantId?: string | undefined;
  readonly userId?: string | undefined;
  readonly tags?: Record<string, string> | undefined;
  readonly extra?: Record<string, unknown> | undefined;
}

export interface ErrorReporterPort {
  readonly enabled: boolean;
  readonly provider: 'noop' | 'sentry';
  captureException(error: unknown, context?: ErrorReportContext): Promise<void>;
  captureMessage(
    message: string,
    level?: 'info' | 'warning' | 'error',
    context?: ErrorReportContext
  ): Promise<void>;
}

export class NoopErrorReporter implements ErrorReporterPort {
  public readonly enabled = false;
  public readonly provider = 'noop' as const;

  public async captureException(
    _error: unknown,
    _context?: ErrorReportContext
  ): Promise<void> {
    // Intentionally disabled by default when SENTRY_DSN is unset.
  }

  public async captureMessage(
    _message: string,
    _level?: 'info' | 'warning' | 'error',
    _context?: ErrorReportContext
  ): Promise<void> {
    // Intentionally disabled by default when SENTRY_DSN is unset.
  }
}
