#!/usr/bin/env node
/**
 * Lints CSS linear() spring easings for end-of-animation snaps (Rule S1 / Part C #3).
 *
 * Usage:
 *   node scripts/check-easing.mjs                    # Audits all linear() tokens in src/web/ui/tokens.css
 *   node scripts/check-easing.mjs "linear(0, ..., 1)" # Audits explicit easing string(s)
 */
import fs from 'node:fs';
import path from 'node:path';

export function parseLinearEasing(easing) {
  const m = easing.match(/linear\((.*)\)/s);
  if (!m) {
    throw new Error(`Not a linear() easing: ${easing.slice(0, 60)}`);
  }
  const raw = m[1]
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => x.split(/\s+/));
  const n = raw.length;
  if (n < 2) {
    throw new Error('linear() easing requires at least 2 stops');
  }
  return raw.map((parts, idx) => {
    const val = Number.parseFloat(parts[0]);
    const t = parts[1] ? Number.parseFloat(parts[1]) / 100 : idx / (n - 1);
    return [t, val];
  });
}

export function checkEasing(easing, travelPx = 100) {
  const pts = parseLinearEasing(easing);
  const len = pts.length;
  const lastJump = Math.abs(pts[len - 1][1] - pts[len - 2][1]);
  const dt = Math.max(1e-6, pts[len - 1][0] - pts[len - 2][0]);
  const endVelocity = lastJump / dt;
  const peak = Math.max(...pts.map((p) => p[1]));
  const lastStepFromOne = Math.abs(pts[len - 2][1] - 1);
  return {
    stops: len,
    firstStop: pts[0][1],
    lastStop: pts[len - 1][1],
    overshootPct: +((peak - 1) * 100).toFixed(1),
    lastStepFromOne: +lastStepFromOne.toFixed(4),
    lastStepJumpPx: +(lastStepFromOne * travelPx).toFixed(2),
    endVelocity: +endVelocity.toFixed(3),
  };
}

export function auditTokensFile(tokensPath) {
  const css = fs.readFileSync(tokensPath, 'utf8');
  const matches = [...css.matchAll(/(--[\w-]+)\s*:\s*(linear\([^;]+\));/g)];
  if (matches.length === 0) {
    throw new Error(`No linear() easing tokens found in ${tokensPath}`);
  }
  const results = [];
  const failures = [];
  for (const [, tokenName, expr] of matches) {
    const report = checkEasing(expr, 100);
    results.push({ token: tokenName, ...report });
    if (report.firstStop !== 0 || report.lastStop !== 1) {
      failures.push(`${tokenName}: must start at 0 and end at 1 (got ${report.firstStop}..${report.lastStop})`);
    }
    if (report.lastStepJumpPx > 0.05) {
      failures.push(`${tokenName}: lastStepJumpPx=${report.lastStepJumpPx} exceeds 0.05px per 100px travel`);
    }
    if (tokenName.includes('critical') && report.overshootPct > 0) {
      failures.push(`${tokenName}: critical spring must have 0% overshoot (got ${report.overshootPct}%)`);
    }
  }
  return { results, failures };
}

const isMain = (process.argv[1] || '').endsWith('check-easing.mjs');
if (isMain) {
  const args = process.argv.slice(2);
  if (args.length > 0) {
    let failed = false;
    for (const arg of args) {
      const report = checkEasing(arg, 100);
      console.log(report);
      if (report.lastStepJumpPx > 0.05 || report.firstStop !== 0 || report.lastStop !== 1) {
        failed = true;
      }
    }
    if (failed) process.exit(1);
  } else {
    const tokensFile = path.resolve(process.cwd(), 'src/web/ui/tokens.css');
    const { results, failures } = auditTokensFile(tokensFile);
    for (const r of results) {
      console.log(
        `[check:easing] ${r.token}: stops=${r.stops} overshoot=${r.overshootPct}% lastStepJumpPx=${r.lastStepJumpPx}px endVel=${r.endVelocity}`
      );
    }
    if (failures.length > 0) {
      for (const f of failures) console.error(`[check:easing] FAIL: ${f}`);
      process.exit(1);
    }
    console.log(`[check:easing] PASS (${results.length} spring tokens verified <= 0.05px end snap)`);
  }
}
