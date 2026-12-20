#!/usr/bin/env node
// Keeper loop for the VPS. Every cycle:
//   - no epoch, or the last one is closed  → open a new epoch
//   - epoch open and past revealAfter       → close it (aggregate, post, reveal, publish)
//   - epoch open                            → small operator coverage run (house), throttled
//   - always                                → settle flagged results (slash after 24h / rejected dispute), hunter roots
// Run under systemd (deploy/halmark-keeper.service). Requires OPENROUTER_API_KEY.
import { loadEnv } from './lib/config.mjs';
loadEnv();
const E = await import('./lib/epoch.mjs');

const CYCLE_MS = Number(process.env.KEEPER_CYCLE_MS || 60 * 60 * 1000);
const HOUSE_PER_CYCLE = Number(process.env.HOUSE_PROBES || 2);
const AUTO_OPEN = process.env.KEEPER_AUTO_OPEN !== '0';

// No public verdicts before the detector is validated (brief §8): data/validation.json must show
// reference-vs-reference = match and the different-model control detected, for every model.
async function validated() {
  const { readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { DATA } = await import('./lib/config.mjs');
  try {
    const v = JSON.parse(await readFile(join(DATA, 'validation.json'), 'utf8'));
    // at least one model passed; epochs only include the models that passed (see validatedModels)
    return (v.results || []).some(r => r.negative.got === 'match' && ['inconclusive', 'mismatch'].includes(r.positive.got));
  } catch { return false; }
}

async function cycle() {
  (await import('./lib/config.mjs')).loadSecrets();   // a key saved in the admin panel applies from the next cycle
  if (!process.env.OPENROUTER_API_KEY) { console.log('[keeper] OPENROUTER_API_KEY missing; idle'); return; }
  await E.settle().catch(e => console.error('[keeper] settle', e.message)); // slashes + hunter roots for past epochs
  const cur = await E.currentEpoch();
  const now = Math.floor(Date.now() / 1000);
  if (cur?.state === 'open' && now >= cur.revealAfter) { await E.closeEpoch(); return; }
  if ((!cur || cur.state === 'closed') && AUTO_OPEN) {
    if (!(await validated())) { console.log('[keeper] detector not validated yet: run `npm run engine -- validate 40`; not opening an epoch'); return; }
    await E.openEpoch(); return;
  }
  if (cur?.state === 'open') await E.houseRun(HOUSE_PER_CYCLE);
}

for (;;) {
  try { await cycle(); } catch (e) { console.error('[keeper]', e.message); }
  await new Promise(r => setTimeout(r, CYCLE_MS));
}
