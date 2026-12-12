import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const rootDir = process.cwd();
const esbuildBin = path.join(
  rootDir,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild'
);

if (!fs.existsSync(esbuildBin)) {
  throw new Error(
    `[build:server] esbuild binary not found at ${esbuildBin}. Run npm ci first.`
  );
}

const outDir = path.join(rootDir, 'dist', 'server');
fs.mkdirSync(outDir, { recursive: true });

execFileSync(
  esbuildBin,
  [
    'src/server/entry/web.ts',
    'src/server/entry/worker.ts',
    '--bundle',
    '--platform=node',
    '--target=node22',
    '--format=esm',
    '--packages=external',
    '--tsconfig=tsconfig.json',
    '--define:__HARBOUROS_PROD_BUNDLE__=true',
    '--minify',
    `--outdir=${outDir}`,
  ],
  { stdio: 'inherit', cwd: rootDir }
);

for (const name of ['web.js', 'worker.js']) {
  const full = path.join(outDir, name);
  if (!fs.existsSync(full)) {
    throw new Error(`[build:server] Expected server bundle missing: ${full}`);
  }
  const kb = (fs.statSync(full).size / 1024).toFixed(1);
  console.log(`[build:server] Bundled dist/server/${name} (${kb} KB)`);
}
