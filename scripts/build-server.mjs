import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const rootDir = process.cwd();
const backendDir = path.join(rootDir, 'backend');
const binDir = path.join(backendDir, 'bin');
fs.mkdirSync(binDir, { recursive: true });

function resolveGoBinary() {
  for (const candidate of ['go', '/tmp/go/bin/go', '/usr/local/go/bin/go']) {
    const res = spawnSync(candidate, ['version'], { encoding: 'utf8' });
    if (res.status === 0) {
      return candidate;
    }
  }
  return null;
}

const binaries = [
  { name: 'harbouros-api', pkg: './cmd/harbouros-api' },
  { name: 'harbouros-worker', pkg: './cmd/harbouros-worker' },
  { name: 'harbourctl', pkg: './cmd/harbourctl' },
];

const goBin = resolveGoBinary();
if (!goBin) {
  const allPresent = binaries.every((b) => fs.existsSync(path.join(binDir, b.name)));
  if (allPresent) {
    for (const b of binaries) {
      fs.chmodSync(path.join(binDir, b.name), 0o755);
    }
    console.log('[build:server] Go toolchain not on PATH; using prebuilt Go binaries in backend/bin/.');
    process.exit(0);
  }
  throw new Error(
    '[build:server] Go toolchain not found (checked go, /tmp/go/bin/go, /usr/local/go/bin/go) and backend/bin/ binaries are missing.'
  );
}

const env = {
  ...process.env,
  CGO_ENABLED: '0',
  GOPATH: process.env.GOPATH ?? '/tmp/gopath',
  GOCACHE: process.env.GOCACHE ?? '/tmp/gocache',
};

for (const bin of binaries) {
  const outPath = path.join(binDir, bin.name);
  execFileSync(
    goBin,
    ['-C', backendDir, 'build', '-trimpath', '-ldflags=-s -w', '-o', outPath, bin.pkg],
    { stdio: 'inherit', cwd: rootDir, env }
  );
  fs.chmodSync(outPath, 0o755);
  const mb = (fs.statSync(outPath).size / (1024 * 1024)).toFixed(2);
  console.log(`[build:server] Compiled Go binary backend/bin/${bin.name} (${mb} MB)`);
}
