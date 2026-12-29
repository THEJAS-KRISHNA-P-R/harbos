/**
 * HarbourOS Development-Only Gateway (Vite HMR + PGlite wire bridge + Go API proxy).
 *
 * Production runs ONLY the statically compiled Go binary (`backend/bin/harbouros-api`
 * in the distroless Docker image). This script refuses to start when APP_ENV or
 * NODE_ENV is set to "production".
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { gzipSync } from 'node:zlib';

const ROOT_DIR = process.cwd();
const BIN_DIR = path.join(ROOT_DIR, 'backend', 'bin');
const API_BIN = path.join(BIN_DIR, 'harbouros-api');
const CTL_BIN = path.join(BIN_DIR, 'harbourctl');
const MIGRATIONS_DIR = path.join(ROOT_DIR, 'db', 'migrations');
const PGLITE_WIRE_SCRIPT = path.join(ROOT_DIR, 'backend', 'internal', 'testdb', 'pglite_wire.mjs');

const PUBLIC_PORT = Number(process.env.PORT ?? '3000');
const GO_API_PORT = Number(process.env.GO_API_PORT ?? '18080');
const APP_ENV = (process.env.APP_ENV ?? process.env.NODE_ENV ?? 'development').trim().toLowerCase();
const NODE_ENV_RAW = (process.env.NODE_ENV ?? '').trim().toLowerCase();

if (APP_ENV === 'production' || NODE_ENV_RAW === 'production') {
  console.error(
    '[harbouros] REFUSED: server.ts is development-only and must not run with APP_ENV=production or NODE_ENV=production. ' +
      'Run the compiled Go binary (/usr/local/bin/harbouros-api or `npm start`) with STATIC_DIR=dist instead.'
  );
  process.exit(1);
}

const OTP_DEV_ECHO = (process.env.OTP_DEV_ECHO ?? 'true').toLowerCase() !== 'false';
const DEMO_MODE = (process.env.DEMO_MODE ?? 'false').toLowerCase() === 'true';

const children: ChildProcess[] = [];
let activeGateway: http.Server | null = null;
let shuttingDown = false;

function signalChildren(signal: NodeJS.Signals): void {
  for (const child of children) {
    if (child.exitCode === null && !child.killed) {
      child.kill(signal);
    }
  }
}

function waitForChildrenExit(timeoutMs: number): Promise<void> {
  const alive = children.filter((child) => child.exitCode === null);
  if (alive.length === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signalChildren('SIGKILL');
      resolve();
    }, timeoutMs);
    let remaining = alive.length;
    const onDone = (): void => {
      remaining -= 1;
      if (remaining <= 0) {
        clearTimeout(timer);
        resolve();
      }
    };
    for (const child of alive) {
      child.once('exit', onDone);
    }
  });
}

async function gracefulShutdown(signal: NodeJS.Signals, exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[harbouros] Received ${signal}; draining in-flight requests...`);

  const drainTimeoutMs = 10_000;
  if (activeGateway) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        console.warn('[harbouros] HTTP drain timeout reached; forcing remaining connections closed.');
        activeGateway?.closeAllConnections?.();
        resolve();
      }, drainTimeoutMs);
      activeGateway?.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  signalChildren('SIGTERM');
  await waitForChildrenExit(5_000);
  process.exit(exitCode);
}

process.on('SIGINT', () => {
  void gracefulShutdown('SIGINT', 0);
});
process.on('SIGTERM', () => {
  void gracefulShutdown('SIGTERM', 0);
});

function ensureGoBinaries(): void {
  if (!existsSync(API_BIN) || !existsSync(CTL_BIN)) {
    console.log('[harbouros] Dev Go backend binaries not found; compiling via scripts/build-server.mjs...');
    const build = spawnSync(process.execPath, [path.join(ROOT_DIR, 'scripts', 'build-server.mjs')], {
      cwd: ROOT_DIR,
      stdio: 'inherit',
      env: process.env,
    });
    if (build.status !== 0) {
      throw new Error(`Go backend build failed with exit code ${build.status ?? -1}`);
    }
  }
  chmodSync(API_BIN, 0o755);
  chmodSync(CTL_BIN, 0o755);
}

async function startLocalPGliteWire(): Promise<{ appUrl: string; platformUrl: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PGLITE_WIRE_SCRIPT], {
      cwd: ROOT_DIR,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    children.push(child);

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Timed out waiting for local PGlite PostgreSQL 16 wire bridge'));
    }, 25_000);

    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('READY ')) {
        clearTimeout(timer);
        const port = trimmed.slice('READY '.length).trim();
        resolve({
          appUrl: `postgres://harbour_app@127.0.0.1:${port}/postgres?sslmode=disable&pool_max_conns=4`,
          platformUrl: `postgres://postgres@127.0.0.1:${port}/postgres?sslmode=disable&pool_max_conns=2`,
        });
      }
    });

    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Local PGlite wire bridge exited unexpectedly (code ${code ?? -1})`));
    });
  });
}

async function waitForGoReady(port: number, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/readyz`);
      if (res.ok) {
        return;
      }
    } catch (err) {
      void err;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Go harbouros-api did not become ready on 127.0.0.1:${port} within ${timeoutMs}ms`);
}

function isGoBackendPath(urlPath: string): boolean {
  return (
    urlPath === '/healthz' ||
    urlPath === '/readyz' ||
    urlPath === '/metrics' ||
    urlPath === '/api' ||
    urlPath.startsWith('/api/')
  );
}

function normalizeRemoteIp(remoteAddr: string | undefined): string {
  const raw = (remoteAddr ?? '127.0.0.1').trim();
  return raw.startsWith('::ffff:') ? raw.slice('::ffff:'.length) : raw;
}

function proxyToGoApi(req: IncomingMessage, res: ServerResponse): void {
  const socketIp = normalizeRemoteIp(req.socket.remoteAddress);
  const targetHeaders: Record<string, string | string[] | undefined> = {
    ...req.headers,
    host: `127.0.0.1:${GO_API_PORT}`,
    // Always overwrite client-supplied forwarding headers with the real socket IP.
    'x-forwarded-for': socketIp,
  };
  delete targetHeaders['x-real-ip'];
  delete targetHeaders['forwarded'];

  const upstream = http.request(
    {
      hostname: '127.0.0.1',
      port: GO_API_PORT,
      path: req.url ?? '/',
      method: req.method ?? 'GET',
      headers: targetHeaders,
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      if ((upstreamRes.headers['content-type'] ?? '').includes('text/event-stream')) {
        res.flushHeaders();
      }
      upstreamRes.pipe(res);
    }
  );

  upstream.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { code: 'UPSTREAM_GO_UNAVAILABLE', message: err.message },
        })
      );
    } else {
      res.end();
    }
  });

  req.pipe(upstream);
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg']);

interface CachedStaticAsset {
  raw: Buffer;
  gzip: Buffer | null;
  contentType: string;
  cacheControl: string;
}

const staticAssetCache = new Map<string, CachedStaticAsset>();

function sendNotFound(res: ServerResponse): void {
  res.writeHead(404, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  });
  res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Not found' } }));
}

function serveStaticDist(req: IncomingMessage, res: ServerResponse): void {
  const distDir = path.resolve(ROOT_DIR, 'dist');
  const rawReqPath = (req.url ?? '/').split('?')[0] ?? '/';
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawReqPath);
  } catch {
    sendNotFound(res);
    return;
  }
  if (decodedPath.includes('\0')) {
    sendNotFound(res);
    return;
  }
  const safeRel = decodedPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const candidate = path.resolve(distDir, safeRel === '' ? 'index.html' : safeRel);
  const insideDist = candidate.startsWith(distDir + path.sep);
  let filePath = insideDist ? candidate : path.join(distDir, 'index.html');
  try {
    if (!insideDist || !existsSync(filePath) || statSync(filePath).isDirectory()) {
      filePath = path.join(distDir, 'index.html');
    }
  } catch {
    filePath = path.join(distDir, 'index.html');
  }
  if (!existsSync(filePath)) {
    sendNotFound(res);
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const isHtml = ext === '.html';
  let asset = !isHtml ? staticAssetCache.get(filePath) : undefined;
  if (!asset) {
    let raw: Buffer;
    try {
      raw = readFileSync(filePath);
    } catch {
      sendNotFound(res);
      return;
    }
    const compressible = COMPRESSIBLE_EXTS.has(ext) && raw.length >= 1024;
    asset = {
      raw,
      gzip: compressible ? gzipSync(raw, { level: 6 }) : null,
      contentType: MIME_TYPES[ext] ?? 'application/octet-stream',
      cacheControl: isHtml ? 'no-cache' : 'public, max-age=31536000, immutable',
    };
    if (!isHtml && staticAssetCache.size < 256) {
      staticAssetCache.set(filePath, asset);
    }
  }
  const acceptGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''));
  const useGzip = Boolean(asset.gzip && acceptGzip);
  const body = useGzip ? asset.gzip! : asset.raw;
  const headers: Record<string, string | number> = {
    'Content-Type': asset.contentType,
    'Cache-Control': asset.cacheControl,
    'Content-Length': body.length,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  };
  if (asset.gzip) {
    headers['Vary'] = 'Accept-Encoding';
  }
  if (useGzip) {
    headers['Content-Encoding'] = 'gzip';
  }
  res.writeHead(200, headers);
  res.end(body);
}

async function main(): Promise<void> {
  ensureGoBinaries();

  let databaseUrl = (process.env.DATABASE_URL ?? '').trim();
  let platformDatabaseUrl = (process.env.DATABASE_PLATFORM_URL ?? '').trim();

  if (!databaseUrl) {
    console.log('[harbouros] Starting local PostgreSQL 16 (PGlite) wire bridge for Go backend...');
    const pg = await startLocalPGliteWire();
    databaseUrl = pg.appUrl;
    platformDatabaseUrl = pg.platformUrl;
  } else if (!platformDatabaseUrl) {
    platformDatabaseUrl = databaseUrl;
  }

  // Dev-only random secrets shared between harbourctl migrate and harbouros-api
  const sharedEnv: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    ),
    APP_ENV,
    NODE_ENV: APP_ENV,
    DEMO_MODE: DEMO_MODE ? 'true' : 'false',
    OTP_DEV_ECHO: OTP_DEV_ECHO ? 'true' : 'false',
    JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET ?? `dev-jwt-${randomBytes(24).toString('hex')}`,
    QR_HMAC_SECRET: process.env.QR_HMAC_SECRET ?? `dev-qr-${randomBytes(24).toString('hex')}`,
    PAYMENTS_WEBHOOK_SECRET: process.env.PAYMENTS_WEBHOOK_SECRET ?? `dev-pay-${randomBytes(24).toString('hex')}`,
    BANK_NODAL_WEBHOOK_SECRET: process.env.BANK_NODAL_WEBHOOK_SECRET ?? `dev-nodal-${randomBytes(24).toString('hex')}`,
    APP_ENCRYPTION_KEY: process.env.APP_ENCRYPTION_KEY ?? randomBytes(32).toString('hex'),
  };

  // 1. Run Go SQL migrations for local dev DB
  const migrateRes = spawnSync(CTL_BIN, ['migrate', '--dir', MIGRATIONS_DIR], {
    cwd: ROOT_DIR,
    stdio: 'inherit',
    env: {
      ...sharedEnv,
      DATABASE_URL: platformDatabaseUrl,
      DATABASE_PLATFORM_URL: platformDatabaseUrl,
    },
  });
  if (migrateRes.status !== 0) {
    throw new Error(`harbourctl migrate failed with exit code ${migrateRes.status ?? -1}`);
  }

  // 2. Start compiled Go harbouros-api backend on internal port (TRUST_PROXY=1 for local dev proxy)
  const goApi = spawn(API_BIN, [], {
    cwd: ROOT_DIR,
    stdio: 'inherit',
    env: {
      ...sharedEnv,
      PORT: String(GO_API_PORT),
      TRUST_PROXY: '1',
      DATABASE_URL: databaseUrl,
      DATABASE_PLATFORM_URL: platformDatabaseUrl,
      STATIC_DIR: path.join(ROOT_DIR, 'dist'),
    },
  });
  children.push(goApi);
  goApi.on('exit', (code, signal) => {
    if (shuttingDown) return;
    console.error(`[harbouros] Go harbouros-api exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
    void gracefulShutdown('SIGTERM', code ?? 1);
  });

  await waitForGoReady(GO_API_PORT);

  // 3. Mount Vite dev middleware on PUBLIC_PORT with proxy to Go backend
  const { createServer: createViteServer } = await import('vite');
  const vite = await createViteServer({
    server: { middlewareMode: true },
    appType: 'spa',
  });

  const gateway = http.createServer((req, res) => {
    const reqPath = (req.url ?? '/').split('?')[0] ?? '/';
    if (isGoBackendPath(reqPath)) {
      proxyToGoApi(req, res);
      return;
    }
    if (vite.middlewares) {
      vite.middlewares(req, res, () => {
        serveStaticDist(req, res);
      });
      return;
    }
    serveStaticDist(req, res);
  });
  activeGateway = gateway;

  gateway.listen(PUBLIC_PORT, '0.0.0.0', () => {
    console.log(
      `[harbouros] Dev port ${PUBLIC_PORT} ready -> Go backend (harbouros-go-api :${GO_API_PORT}) + Vite SPA dev`
    );
  });
}

main().catch((err) => {
  console.error('[harbouros] Fatal boot error:', err);
  signalChildren('SIGTERM');
  process.exit(1);
});
