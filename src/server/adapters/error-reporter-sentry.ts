import crypto from 'node:crypto';
import { config } from '@server/config.ts';
import { logger } from '@server/platform/logger.ts';
import {
  NoopErrorReporter,
  type ErrorReportContext,
  type ErrorReporterPort,
} from '@server/ports/error-reporter.ts';

export interface ParsedSentryDsn {
  readonly protocol: 'http:' | 'https:';
  readonly publicKey: string;
  readonly host: string;
  readonly pathPrefix: string;
  readonly projectId: string;
  readonly envelopeUrl: string;
}

export function parseSentryDsn(rawDsn: string): ParsedSentryDsn {
  const trimmed = rawDsn.trim();
  if (!trimmed) {
    throw new Error('Sentry DSN is empty');
  }
  const url = new URL(trimmed);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`Unsupported Sentry DSN protocol: ${url.protocol}`);
  }
  const publicKey = decodeURIComponent(url.username);
  if (!publicKey) {
    throw new Error('Sentry DSN is missing public key');
  }
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length === 0) {
    throw new Error('Sentry DSN is missing project ID');
  }
  const projectId = segments[segments.length - 1]!;
  if (!/^\d+$/.test(projectId)) {
    throw new Error(`Invalid Sentry project ID: ${projectId}`);
  }
  const prefixParts = segments.slice(0, -1);
  const pathPrefix = prefixParts.length > 0 ? `/${prefixParts.join('/')}` : '';
  const envelopeUrl = `${url.protocol}//${url.host}${pathPrefix}/api/${projectId}/envelope/`;

  return {
    protocol: url.protocol,
    publicKey,
    host: url.host,
    pathPrefix,
    projectId,
    envelopeUrl,
  };
}

const SENSITIVE_KEY_RE = /secret|token|password|pin|authorization|cookie|account_number|key/i;

function scrubExtra(
  extra: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!extra) return undefined;
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(extra)) {
    clean[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : v;
  }
  return clean;
}

export interface SentryAdapterOptions {
  dsn: string;
  environment?: string | undefined;
  release?: string | undefined;
  timeoutMs?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}

export class SentryErrorReporter implements ErrorReporterPort {
  public readonly enabled = true;
  public readonly provider = 'sentry' as const;
  private readonly parsedDsn: ParsedSentryDsn;
  private readonly environment: string;
  private readonly release: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: SentryAdapterOptions) {
    this.parsedDsn = parseSentryDsn(options.dsn);
    this.environment = (options.environment ?? config.NODE_ENV).trim() || config.NODE_ENV;
    this.release = (options.release ?? 'harbouros@1.0.0').trim() || 'harbouros@1.0.0';
    this.timeoutMs = options.timeoutMs ?? 2_500;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  public getEnvelopeUrl(): string {
    return this.parsedDsn.envelopeUrl;
  }

  private async postEnvelope(eventPayload: Record<string, unknown>): Promise<void> {
    const eventId = crypto.randomBytes(16).toString('hex');
    const sentAt = new Date().toISOString();
    const header = JSON.stringify({
      event_id: eventId,
      sent_at: sentAt,
      dsn: `${this.parsedDsn.protocol}//${this.parsedDsn.publicKey}@${this.parsedDsn.host}${this.parsedDsn.pathPrefix}/${this.parsedDsn.projectId}`,
    });
    const itemHeader = JSON.stringify({ type: 'event' });
    const body = JSON.stringify({
      event_id: eventId,
      timestamp: sentAt,
      platform: 'node',
      environment: this.environment,
      release: this.release,
      ...eventPayload,
    });
    const envelope = `${header}\n${itemHeader}\n${body}`;

    try {
      const res = await this.fetchImpl(this.parsedDsn.envelopeUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-sentry-envelope',
          'x-sentry-auth': `Sentry sentry_version=7, sentry_client=harbouros/1.0.0, sentry_key=${this.parsedDsn.publicKey}`,
        },
        body: envelope,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) {
        logger.warn('Sentry envelope delivery returned non-2xx', {
          status: res.status,
          projectId: this.parsedDsn.projectId,
        });
      }
    } catch (err) {
      logger.warn('Sentry envelope delivery failed (ignored)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  public async captureException(
    error: unknown,
    context?: ErrorReportContext
  ): Promise<void> {
    const errObj =
      error instanceof Error ? error : new Error(typeof error === 'string' ? error : String(error));
    const tags: Record<string, string> = {
      service: context?.service ?? 'harbouros-api',
      ...(context?.tenantId ? { tenant_id: context.tenantId } : {}),
      ...(context?.method ? { http_method: context.method } : {}),
      ...(context?.statusCode ? { http_status: String(context.statusCode) } : {}),
      ...(context?.tags ?? {}),
    };

    await this.postEnvelope({
      level: 'error',
      exception: {
        values: [
          {
            type: errObj.name || 'Error',
            value: errObj.message,
            stacktrace: errObj.stack
              ? {
                  frames: errObj.stack
                    .split('\n')
                    .slice(1, 16)
                    .map((line) => ({ filename: line.trim() })),
                }
              : undefined,
          },
        ],
      },
      tags,
      extra: scrubExtra({
        requestId: context?.requestId,
        path: context?.path,
        ...(context?.extra ?? {}),
      }),
      ...(context?.userId ? { user: { id: context.userId } } : {}),
    });
  }

  public async captureMessage(
    message: string,
    level: 'info' | 'warning' | 'error' = 'error',
    context?: ErrorReportContext
  ): Promise<void> {
    await this.postEnvelope({
      level,
      message,
      tags: {
        service: context?.service ?? 'harbouros-api',
        ...(context?.tenantId ? { tenant_id: context.tenantId } : {}),
        ...(context?.tags ?? {}),
      },
      extra: scrubExtra({
        requestId: context?.requestId,
        path: context?.path,
        ...(context?.extra ?? {}),
      }),
    });
  }
}

let defaultReporter: ErrorReporterPort | null = null;

export function createDefaultErrorReporter(options?: {
  dsn?: string | undefined;
  environment?: string | undefined;
  release?: string | undefined;
}): ErrorReporterPort {
  const dsn = (options?.dsn ?? config.SENTRY_DSN).trim();
  if (!dsn) {
    return new NoopErrorReporter();
  }
  try {
    return new SentryErrorReporter({
      dsn,
      environment: options?.environment ?? (config.SENTRY_ENVIRONMENT || config.NODE_ENV),
      release: options?.release ?? (config.SENTRY_RELEASE || 'harbouros@1.0.0'),
    });
  } catch (err) {
    logger.warn('Invalid SENTRY_DSN configured; falling back to NoopErrorReporter', {
      error: err instanceof Error ? err.message : String(err),
    });
    return new NoopErrorReporter();
  }
}

export function getDefaultErrorReporter(): ErrorReporterPort {
  if (!defaultReporter) {
    defaultReporter = createDefaultErrorReporter();
  }
  return defaultReporter;
}
