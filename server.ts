import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';

const ROOT_DIR = process.cwd();
const BIN_DIR = path.join(ROOT_DIR, 'backend', 'bin');
const API_BIN = path.join(BIN_DIR, 'harbouros-api');
const CTL_BIN = path.join(BIN_DIR, 'harbourctl');
const MIGRATIONS_DIR = path.join(ROOT_DIR, 'db', 'migrations');
const PGLITE_WIRE_SCRIPT = path.join(ROOT_DIR, 'backend', 'internal', 'testdb', 'pglite_wire.mjs');

const PUBLIC_PORT = Number(process.env.PORT ?? '3000');
const GO_API_PORT = Number(process.env.GO_API_PORT ?? '18080');
const APP_ENV = (process.env.APP_ENV ?? process.env.NODE_ENV ?? 'development').toLowerCase();
const IS_PROD = APP_ENV === 'production';
const DEMO_MODE = !IS_PROD && (process.env.DEMO_MODE ?? 'true').toLowerCase() !== 'false';
const OTP_DEV_ECHO = !IS_PROD && (process.env.OTP_DEV_ECHO ?? 'true').toLowerCase() !== 'false';

const children: ChildProcess[] = [];

function shutdownChildren(): void {
  for (const child of children) {
    if (child.exitCode === null && !child.killed) {
      child.kill('SIGTERM');
    }
  }
}

process.on('SIGINT', () => {
  shutdownChildren();
  process.exit(0);
});
process.on('SIGTERM', () => {
  shutdownChildren();
  process.exit(0);
});

function ensureGoBinaries(): void {
  if (existsSync(API_BIN) && existsSync(CTL_BIN)) {
    return;
  }
  console.log('[harbouros] Go backend binaries not found; compiling via scripts/build-server.mjs...');
  const build = spawnSync(process.execPath, [path.join(ROOT_DIR, 'scripts', 'build-server.mjs')], {
    cwd: ROOT_DIR,
    stdio: 'inherit',
    env: process.env,
  });
  if (build.status !== 0) {
    throw new Error(`Go backend build failed with exit code ${build.status ?? -1}`);
  }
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

function proxyToGoApi(req: IncomingMessage, res: ServerResponse): void {
  const targetHeaders: Record<string, string | string[] | undefined> = {
    ...req.headers,
    host: `127.0.0.1:${GO_API_PORT}`,
  };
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

function serveStaticDist(req: IncomingMessage, res: ServerResponse): void {
  const distDir = path.join(ROOT_DIR, 'dist');
  const reqPath = (req.url ?? '/').split('?')[0] ?? '/';
  const safeRel = path.posix.normalize(reqPath).replace(/^(\.\.(\/|\\|$))+/, '');
  let filePath = path.join(distDir, safeRel === '/' ? 'index.html' : safeRel);
  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    filePath = path.join(distDir, 'index.html');
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
  });
  res.end(readFileSync(filePath));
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

  // Generate consistent per-boot dev secrets shared between harbourctl seed-demo and harbouros-api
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

  // 1. Run Go SQL migrations as platform role (creates harbour_app role & all 20 migrations)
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

  // 2. Seed Munambam Fishing Harbour demo data via Go harbourctl when DEMO_MODE=true (non-prod only)
  if (DEMO_MODE) {
    const seedRes = spawnSync(CTL_BIN, ['seed-demo'], {
      cwd: ROOT_DIR,
      stdio: 'inherit',
      env: {
        ...sharedEnv,
        DATABASE_URL: databaseUrl,
        DATABASE_PLATFORM_URL: platformDatabaseUrl,
      },
    });
    if (seedRes.status !== 0) {
      throw new Error(`harbourctl seed-demo failed with exit code ${seedRes.status ?? -1}`);
    }
  }

  // 3. Start compiled Go harbouros-api backend on internal port 8080
  const goApi = spawn(API_BIN, [], {
    cwd: ROOT_DIR,
    stdio: 'inherit',
    env: {
      ...sharedEnv,
      PORT: String(GO_API_PORT),
      DATABASE_URL: databaseUrl,
      DATABASE_PLATFORM_URL: platformDatabaseUrl,
      STATIC_DIR: path.join(ROOT_DIR, 'dist'),
    },
  });
  children.push(goApi);
  goApi.on('exit', (code, signal) => {
    console.error(`[harbouros] Go harbouros-api exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
    shutdownChildren();
    process.exit(code ?? 1);
  });

  await waitForGoReady(GO_API_PORT);

  // 4. Mount Vite dev middleware (or static dist in prod) on port 3000 with direct proxy to Go backend
  let viteMiddleware: ((req: IncomingMessage, res: ServerResponse, next: () => void) => void) | null = null;
  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    viteMiddleware = vite.middlewares;
  }

  const gateway = http.createServer((req, res) => {
    const reqPath = (req.url ?? '/').split('?')[0] ?? '/';
    if (isGoBackendPath(reqPath)) {
      proxyToGoApi(req, res);
      return;
    }
    if (viteMiddleware) {
      viteMiddleware(req, res, () => {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
      });
      return;
    }
    serveStaticDist(req, res);
  });

  gateway.listen(PUBLIC_PORT, '0.0.0.0', () => {
    console.log(
      `[harbouros] Port ${PUBLIC_PORT} ready -> Go backend (harbouros-go-api :${GO_API_PORT}) + ${IS_PROD ? 'static dist/' : 'Vite SPA dev'} (demoMode=${DEMO_MODE})`
    );
  });
}

main().catch((err) => {
  console.error('[harbouros] Fatal boot error:', err);
  shutdownChildren();
  process.exit(1);
});
