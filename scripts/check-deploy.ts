/**
 * Deploy-manifest gate.
 *
 * Why this exists: the Cloud Run manifests once crashed on boot (SMS_PROVIDER defaulted to the
 * production-forbidden `console`; the worker lacked JWT/QR secrets) and nothing in CI noticed because
 * nothing ever started the service from the manifest's own env. This gate does exactly that:
 * it extracts each manifest's env, fills secret references with distinct random values, and imports the
 * real production config loader. If config validation would FATAL in production, this fails in CI.
 *
 * Also enforces Cloud Run-specific rules that Kubernetes habits get wrong.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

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

const MANIFESTS: ReadonlyArray<{ file: string; expectedEntry: string; isWeb: boolean }> = [
  { file: 'deploy/cloud-run-web.yaml', expectedEntry: 'dist/server/web.js', isWeb: true },
  { file: 'deploy/cloud-run-worker.yaml', expectedEntry: 'dist/server/worker.js', isWeb: false },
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
  // The env block ends at the next sibling key of `env:` (probes, resources, ...) at the same indent.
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

function bootConfig(env: Record<string, string>): { ok: boolean; output: string } {
  const r = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      "await import('./src/server/config.ts'); console.log('CONFIG_OK');",
    ],
    { env, encoding: 'utf8', timeout: 30_000 },
  );
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  return { ok: r.status === 0 && output.includes('CONFIG_OK'), output };
}

// 1. Dockerfile & .dockerignore checks
if (!existsSync('Dockerfile')) {
  fail('Dockerfile', 'missing root Dockerfile (required by ci.yml and deploy.yml)');
} else {
  const dockerfile = readFileSync('Dockerfile', 'utf8');
  const fromLines = dockerfile
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^FROM\s+/i.test(l));
  if (fromLines.length < 2) {
    fail('Dockerfile', 'must be a multi-stage build (expected >= 2 FROM stages)');
  } else pass('Dockerfile', `multi-stage build (${fromLines.length} stages)`);

  const unpinnedFrom = fromLines.filter(
    (l) => !/^FROM\s+node:22-[^\s@]+@sha256:[a-f0-9]{64}\b/i.test(l)
  );
  if (unpinnedFrom.length > 0) {
    fail('Dockerfile', `all FROM stages must use digest-pinned node:22-*@sha256:... (found: ${unpinnedFrom.join('; ')})`);
  } else pass('Dockerfile', 'base images are digest-pinned node:22');

  if (!/^\s*USER\s+(?!root\b)\S+/m.test(dockerfile)) {
    fail('Dockerfile', 'runtime stage must run as a non-root USER');
  } else pass('Dockerfile', 'runs as non-root user');

  if (!/^\s*HEALTHCHECK\b[\s\S]*\/readyz/m.test(dockerfile)) {
    fail('Dockerfile', 'missing HEALTHCHECK targeting /readyz');
  } else pass('Dockerfile', 'HEALTHCHECK targets /readyz');

  if (!/CMD\s+\["node",\s*"dist\/server\/web\.js"\]/.test(dockerfile)) {
    fail('Dockerfile', 'CMD must run bundled dist/server/web.js without tsx');
  } else pass('Dockerfile', 'CMD runs bundled dist/server/web.js');

  const runtimeStage = dockerfile.split(/FROM\s+\S+\s+AS\s+runtime/i)[1] ?? '';
  if (/\btsx\b/.test(runtimeStage)) {
    fail('Dockerfile', 'runtime stage must not reference tsx');
  } else pass('Dockerfile', 'runtime stage has no tsx');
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

// 2. package.json production runtime checks
const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
};
if (pkg.scripts?.start !== 'node dist/server/web.js') {
  fail('package.json', `scripts.start must be "node dist/server/web.js" (found: ${pkg.scripts?.start ?? 'missing'})`);
} else pass('package.json', 'scripts.start runs bundled dist/server/web.js');

if (pkg.dependencies && 'tsx' in pkg.dependencies) {
  fail('package.json', 'tsx must be in devDependencies, not runtime dependencies');
} else pass('package.json', 'tsx is not in runtime dependencies');

// 3. SSE heartbeat (15s) & client Last-Event-ID reconnect checks
const realtimeRoutes = readFileSync('src/server/modules/realtime/routes.ts', 'utf8');
if (!/SSE_HEARTBEAT_INTERVAL_MS\s*=\s*15_000\b/.test(realtimeRoutes)) {
  fail('src/server/modules/realtime/routes.ts', 'must define 15s SSE heartbeat (SSE_HEARTBEAT_INTERVAL_MS = 15_000)');
} else if (!/:\s*keepalive/.test(realtimeRoutes) || !/last-event-id/i.test(realtimeRoutes)) {
  fail('src/server/modules/realtime/routes.ts', 'must emit SSE comment keepalive and handle Last-Event-ID replay');
} else {
  pass('src/server/modules/realtime/routes.ts', '15s SSE heartbeat comment and Last-Event-ID replay present');
}

const realtimeClient = readFileSync('src/web/lib/useHarbourRealtime.ts', 'utf8');
if (!/Last-Event-ID/.test(realtimeClient) || !/lastEventIdRef/.test(realtimeClient)) {
  fail('src/web/lib/useHarbourRealtime.ts', 'client SSE hook must send Last-Event-ID on reconnect');
} else {
  pass('src/web/lib/useHarbourRealtime.ts', 'client SSE reconnect sends Last-Event-ID');
}

const allSecrets = new Set<string>();

for (const spec of MANIFESTS) {
  const { file, expectedEntry, isWeb } = spec;
  const m = loadManifest(file);

  if (m.env.length === 0) {
    fail(file, 'could not parse any env entries (manifest shape changed? update scripts/check-deploy.ts)');
    continue;
  }

  // Cloud Run rules
  if (m.env.some((e) => e.name === 'PORT')) {
    fail(file, 'env PORT is reserved by Cloud Run; remove it (containerPort is injected as $PORT)');
  } else pass(file, 'does not set reserved PORT');

  const badKeys = m.env.filter((e) => e.secretName && !/^(latest|\d+)$/.test(e.secretKey ?? ''));
  if (badKeys.length > 0) {
    fail(
      file,
      `secretKeyRef.key must be a Secret Manager version ("latest" or a number); bad: ${badKeys
        .map((e) => `${e.name}->${e.secretKey}`)
        .join(', ')}`,
    );
  } else pass(file, 'all secretKeyRef keys are valid Secret Manager versions');

  for (const e of m.env) if (e.secretName) allSecrets.add(e.secretName);

  if (!/image:\s*IMAGE_PLACEHOLDER\s*$/m.test(m.text)) {
    fail(file, 'image must be IMAGE_PLACEHOLDER (deploy workflow injects the SHA-tagged image it built)');
  } else pass(file, 'image is templated');

  if (/\btsx\b|--loader/.test(m.text)) {
    fail(file, 'production Cloud Run manifest must not invoke tsx or --loader at runtime');
  } else if (!new RegExp(`command:\\s*\\["node",\\s*"${expectedEntry.replace(/\./g, '\\.')}"\\]`).test(m.text)) {
    fail(file, `command must be ["node", "${expectedEntry}"]`);
  } else pass(file, `runs bundled ${expectedEntry} without tsx`);

  if (isWeb) {
    const timeoutMatch = m.text.match(/^\s*timeoutSeconds:\s*(\d+)\s*$/m);
    const timeoutSeconds = timeoutMatch ? Number(timeoutMatch[1]) : 0;
    if (timeoutSeconds < 3600) {
      fail(file, `web timeoutSeconds must be >= 3600 for long-lived SSE streams (found: ${timeoutSeconds || 'missing'})`);
    } else pass(file, `timeoutSeconds is ${timeoutSeconds}s (>= 3600s for SSE)`);
  }

  if (!/containerPort:\s*8080/.test(m.text)) fail(file, 'containerPort 8080 missing');
  else pass(file, 'listens on containerPort 8080');

  if (/port:\s*(?!8080\b)\d+/.test(m.text.replace(/containerPort:\s*\d+/g, ''))) {
    fail(file, 'a probe targets a port other than 8080');
  } else pass(file, 'probes target 8080');

  // The real test: would production config accept exactly this env?
  const boot = bootConfig(bootEnv(m));
  if (!boot.ok) {
    fail(file, `production config rejects this manifest's env:\n${boot.output.split('\n').slice(0, 6).join('\n')}`);
  } else pass(file, 'production config boots with exactly this manifest env');

  // Negative control: dropping a required var MUST make boot fail, or this gate is vacuous.
  const control = bootConfig(bootEnv(m, 'JWT_ACCESS_SECRET'));
  if (control.ok) {
    fail(file, 'negative control failed: config booted without JWT_ACCESS_SECRET (gate is not exercising config)');
  } else pass(file, 'negative control (missing JWT_ACCESS_SECRET) correctly fails boot');

  // Negative control: sharing secrets across purposes MUST fail boot.
  const sharedSecretEnv = bootEnv(m);
  sharedSecretEnv.PAYMENTS_WEBHOOK_SECRET = sharedSecretEnv.QR_HMAC_SECRET ?? '';
  const sharedControl = bootConfig(sharedSecretEnv);
  if (sharedControl.ok) {
    fail(file, 'negative control failed: config booted with PAYMENTS_WEBHOOK_SECRET === QR_HMAC_SECRET');
  } else pass(file, 'negative control (shared purpose secrets) correctly fails boot');
}

console.log(
  `[check-deploy] Secret Manager secrets that must exist before deploy (read access for the runtime service account):\n  ${[
    ...allSecrets,
  ]
    .sort()
    .join('\n  ')}`,
);

if (failures > 0) {
  console.error(`[check-deploy] ${failures} failure(s).`);
  process.exit(1);
}
console.log('[check-deploy] All deploy manifest checks passed.');
