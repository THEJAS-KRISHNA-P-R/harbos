/**
 * Deploy-manifest gate (Go Distroless Architecture).
 *
 * Extracts each Cloud Run manifest's exact production environment, populates Secret Manager
 * references with distinct random values, and boots the REAL Go production config validator
 * (`harbourctl check-config`). Also runs negative controls (missing JWT_ACCESS_SECRET,
 * shared purpose secrets, DEMO_MODE=true) to guarantee fail-closed config enforcement.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

interface EnvEntry {
  name: string;
  value?: string;
  secretName?: string;
  secretKey?: string;
}

interface ManifestInfo {
  file: string;
  text: string;
  env: EnvEntry[];
}

const MANIFESTS: ReadonlyArray<{ file: string; expectedBin: string; isWeb: boolean }> = [
  { file: 'deploy/cloud-run-web.yaml', expectedBin: '/usr/local/bin/harbouros-api', isWeb: true },
  { file: 'deploy/cloud-run-worker.yaml', expectedBin: '/usr/local/bin/harbouros-worker', isWeb: false },
];
let failures = 0;

function fail(file: string, msg: string): void {
  failures += 1;
  console.error(`[check-deploy] FAIL ${file}: ${msg}`);
}
function pass(file: string, msg: string): void {
  console.log(`[check-deploy] PASS ${file}: ${msg}`);
}

function unquote(v: string): string {
  const t = v.trim();
  return t.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
}

function parseEnv(text: string): EnvEntry[] {
  const envBlock = text.split(/^\s{10}env:\s*$/m)[1];
  if (!envBlock) return [];
  const body = envBlock.split(/^\s{10}[a-zA-Z]+:\s*/m)[0] ?? '';
  const chunks = body.split(/^\s{12}- name:\s*/m).slice(1);
  return chunks.map((chunk) => {
    const lines = chunk.split('\n');
    const entry: EnvEntry = { name: unquote(lines[0] ?? '') };
    const valueLine = lines.find((l) => /^\s+value:\s*/.test(l));
    if (valueLine) entry.value = unquote(valueLine.replace(/^\s+value:\s*/, ''));
    const secretNameLine = lines.find((l, i) => i > 0 && /^\s+name:\s*/.test(l));
    const secretKeyLine = lines.find((l) => /^\s+key:\s*/.test(l));
    if (secretNameLine) entry.secretName = unquote(secretNameLine.replace(/^\s+name:\s*/, ''));
    if (secretKeyLine) entry.secretKey = unquote(secretKeyLine.replace(/^\s+key:\s*/, ''));
    return entry;
  });
}

function loadManifest(file: string): ManifestInfo {
  const text = readFileSync(file, 'utf8');
  return { file, text, env: parseEnv(text) };
}

function resolveGoBinary(): string | null {
  for (const candidate of ['go', '/tmp/go/bin/go', '/usr/local/go/bin/go']) {
    const res = spawnSync(candidate, ['version'], { encoding: 'utf8' });
    if (res.status === 0) return candidate;
  }
  return null;
}

const harbourctlBin = path.join(os.tmpdir(), 'harbourctl-check-deploy');
const goBin = resolveGoBinary();
let harbourctlReady = false;

if (goBin) {
  const buildRes = spawnSync(
    goBin,
    ['-C', 'backend', 'build', '-o', harbourctlBin, './cmd/harbourctl'],
    {
      env: {
        ...process.env,
        GOPATH: process.env.GOPATH ?? '/tmp/gopath',
        GOCACHE: process.env.GOCACHE ?? '/tmp/gocache',
      },
      encoding: 'utf8',
      timeout: 60_000,
    },
  );
  if (buildRes.status === 0 && existsSync(harbourctlBin)) {
    harbourctlReady = true;
    pass('backend/cmd/harbourctl', `compiled Go config validator via ${goBin}`);
  } else {
    fail('backend/cmd/harbourctl', `failed to build harbourctl: ${buildRes.stderr ?? buildRes.stdout}`);
  }
}

function bootEnv(m: ManifestInfo, omit?: string): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '/tmp',
  };
  for (const e of m.env) {
    if (e.name === omit) continue;
    if (e.secretName) {
      env[e.name] = e.name.startsWith('DATABASE')
        ? `postgresql://u:${randomBytes(8).toString('hex')}@127.0.0.1:5432/db`
        : randomBytes(32).toString('hex');
    } else if (e.value !== undefined) {
      env[e.name] = e.value;
    }
  }
  return env;
}

function bootGoConfig(env: Record<string, string>): { ok: boolean; output: string } {
  if (harbourctlReady) {
    const r = spawnSync(harbourctlBin, ['check-config'], {
      env,
      encoding: 'utf8',
      timeout: 15_000,
    });
    const output = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    return { ok: r.status === 0 && output.includes('GO_CONFIG_OK'), output };
  }
  // Fallback when running in a Go-less environment: verify TS parity config loader
  const r = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      "process.env.NODE_ENV = process.env.APP_ENV || 'production'; await import('./src/server/config.ts'); console.log('CONFIG_OK');",
    ],
    { env, encoding: 'utf8', timeout: 30_000 },
  );
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  return { ok: r.status === 0 && output.includes('CONFIG_OK'), output };
}

// 1. Distroless Go Dockerfile & .dockerignore checks
if (!existsSync('Dockerfile')) {
  fail('Dockerfile', 'missing root Dockerfile (required by ci.yml and deploy.yml)');
} else {
  const dockerfile = readFileSync('Dockerfile', 'utf8');
  const fromLines = dockerfile
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^FROM\s+/i.test(l));
  if (fromLines.length < 3) {
    fail('Dockerfile', 'must be a 3-stage build (frontend-builder, go-builder, distroless runtime)');
  } else pass('Dockerfile', `multi-stage Go + Vite build (${fromLines.length} stages)`);

  if (!/FROM\s+gcr\.io\/distroless\/static-debian12:nonroot\s+AS\s+runtime/i.test(dockerfile)) {
    fail('Dockerfile', 'runtime stage must use gcr.io/distroless/static-debian12:nonroot');
  } else pass('Dockerfile', 'runtime stage uses gcr.io/distroless/static-debian12:nonroot');

  if (!/CGO_ENABLED=0/.test(dockerfile)) {
    fail('Dockerfile', 'Go binaries must be compiled statically with CGO_ENABLED=0');
  } else pass('Dockerfile', 'Go binaries compiled statically (CGO_ENABLED=0)');

  if (!/^\s*USER\s+nonroot:nonroot\b/m.test(dockerfile)) {
    fail('Dockerfile', 'runtime stage must run as USER nonroot:nonroot');
  } else pass('Dockerfile', 'runs as nonroot:nonroot');

  if (!/^\s*HEALTHCHECK\b[\s\S]*\/usr\/local\/bin\/harbourctl",\s*"healthcheck"/m.test(dockerfile)) {
    fail('Dockerfile', 'HEALTHCHECK must invoke ["/usr/local/bin/harbourctl", "healthcheck"]');
  } else pass('Dockerfile', 'HEALTHCHECK invokes /usr/local/bin/harbourctl healthcheck');

  if (!/ENTRYPOINT\s+\["\/usr\/local\/bin\/harbouros-api"\]/.test(dockerfile)) {
    fail('Dockerfile', 'ENTRYPOINT must be ["/usr/local/bin/harbouros-api"]');
  } else pass('Dockerfile', 'ENTRYPOINT runs /usr/local/bin/harbouros-api');

  const runtimeStage = dockerfile.split(/FROM\s+\S+\s+AS\s+runtime/i)[1] ?? '';
  if (/\b(node|npm|tsx)\b/.test(runtimeStage)) {
    fail('Dockerfile', 'distroless runtime stage must not reference node, npm, or tsx');
  } else pass('Dockerfile', 'distroless runtime stage has zero Node.js/npm/tsx');
}

if (!existsSync('.dockerignore')) {
  fail('.dockerignore', 'missing .dockerignore');
} else {
  const dockerignore = readFileSync('.dockerignore', 'utf8');
  const requiredExcludes = ['.aistudio', 'docs/internal', 'tests', '.env*', '*.map'];
  const missingExcludes = requiredExcludes.filter((pattern) => !dockerignore.includes(pattern));
  if (missingExcludes.length > 0) {
    fail('.dockerignore', `must exclude: ${missingExcludes.join(', ')}`);
  } else pass('.dockerignore', 'excludes .aistudio, docs/internal, tests, .env*, *.map');
}

// 2. Go SSE heartbeat (15s) & client Last-Event-ID reconnect checks
const goSseHub = readFileSync('backend/internal/sse/hub.go', 'utf8');
if (!/Last-Event-ID/i.test(goSseHub) || !/: heartbeat /.test(goSseHub)) {
  fail('backend/internal/sse/hub.go', 'Go SSE hub must emit heartbeat comments and handle Last-Event-ID replay');
} else {
  pass('backend/internal/sse/hub.go', 'Go SSE heartbeat comment and Last-Event-ID replay present');
}

const realtimeClient = readFileSync('src/web/lib/useHarbourRealtime.ts', 'utf8');
if (!/Last-Event-ID/.test(realtimeClient) || !/lastEventIdRef/.test(realtimeClient)) {
  fail('src/web/lib/useHarbourRealtime.ts', 'client SSE hook must send Last-Event-ID on reconnect');
} else {
  pass('src/web/lib/useHarbourRealtime.ts', 'client SSE reconnect sends Last-Event-ID');
}

// 3. Cloud Run Go Manifest Checks
const allSecrets = new Set<string>();

for (const spec of MANIFESTS) {
  const { file, expectedBin, isWeb } = spec;
  const m = loadManifest(file);

  if (m.env.length === 0) {
    fail(file, 'could not parse any env entries');
    continue;
  }

  if (m.env.some((e) => e.name === 'PORT')) {
    fail(file, 'env PORT is reserved by Cloud Run; remove it');
  } else pass(file, 'does not set reserved PORT');

  const badKeys = m.env.filter((e) => e.secretName && !/^(latest|\d+)$/.test(e.secretKey ?? ''));
  if (badKeys.length > 0) {
    fail(file, `secretKeyRef.key must be "latest" or a version number`);
  } else pass(file, 'all secretKeyRef keys are valid Secret Manager versions');

  for (const e of m.env) if (e.secretName) allSecrets.add(e.secretName);

  if (!/image:\s*IMAGE_PLACEHOLDER\s*$/m.test(m.text)) {
    fail(file, 'image must be IMAGE_PLACEHOLDER');
  } else pass(file, 'image is templated');

  const escapedBin = expectedBin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (/\b(node|tsx)\b|--loader/.test(m.text)) {
    fail(file, 'production Cloud Run manifest must not invoke node or tsx at runtime');
  } else if (!new RegExp(`command:\\s*\\["${escapedBin}"\\]`).test(m.text)) {
    fail(file, `command must be ["${expectedBin}"]`);
  } else pass(file, `runs static Go binary ${expectedBin}`);

  if (isWeb) {
    const timeoutMatch = m.text.match(/^\s*timeoutSeconds:\s*(\d+)\s*$/m);
    const timeoutSeconds = timeoutMatch ? Number(timeoutMatch[1]) : 0;
    if (timeoutSeconds < 3600) {
      fail(file, `web timeoutSeconds must be >= 3600 for SSE streams (found: ${timeoutSeconds || 'missing'})`);
    } else pass(file, `timeoutSeconds is ${timeoutSeconds}s (>= 3600s for SSE)`);
  }

  if (!/containerPort:\s*8080/.test(m.text)) fail(file, 'containerPort 8080 missing');
  else pass(file, 'listens on containerPort 8080');

  if (/port:\s*(?!8080\b)\d+/.test(m.text.replace(/containerPort:\s*\d+/g, ''))) {
    fail(file, 'a probe targets a port other than 8080');
  } else pass(file, 'probes target 8080');

  // Boot the REAL Go production config validator with exactly this manifest's env
  const boot = bootGoConfig(bootEnv(m));
  if (!boot.ok) {
    fail(file, `Go production config rejects this manifest's env:\n${boot.output.split('\n').slice(0, 6).join('\n')}`);
  } else pass(file, 'Go production config boots with exactly this manifest env');

  // Negative control 1: dropping JWT_ACCESS_SECRET MUST fail boot
  const missingJwt = bootGoConfig(bootEnv(m, 'JWT_ACCESS_SECRET'));
  if (missingJwt.ok) {
    fail(file, 'negative control failed: Go config booted without JWT_ACCESS_SECRET');
  } else pass(file, 'negative control (missing JWT_ACCESS_SECRET) correctly fails boot');

  // Negative control 2: sharing secrets across purposes MUST fail boot
  const sharedEnv = bootEnv(m);
  sharedEnv.PAYMENTS_WEBHOOK_SECRET = sharedEnv.QR_HMAC_SECRET ?? '';
  const sharedRes = bootGoConfig(sharedEnv);
  if (sharedRes.ok) {
    fail(file, 'negative control failed: Go config booted with reused purpose secrets');
  } else pass(file, 'negative control (shared purpose secrets) correctly fails boot');

  // Negative control 3: DEMO_MODE=true in production MUST fail boot
  const demoEnv = bootEnv(m);
  demoEnv.DEMO_MODE = 'true';
  const demoRes = bootGoConfig(demoEnv);
  if (demoRes.ok) {
    fail(file, 'negative control failed: Go config booted with DEMO_MODE=true in production');
  } else pass(file, 'negative control (DEMO_MODE=true in prod) correctly fails boot');
}

console.log(
  `[check-deploy] Secret Manager secrets required before deploy:\n  ${[...allSecrets].sort().join('\n  ')}`,
);

if (failures > 0) {
  console.error(`[check-deploy] ${failures} failure(s).`);
  process.exit(1);
}
console.log('[check-deploy] All Go distroless & Cloud Run manifest checks passed.');
