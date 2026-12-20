// Epoch lifecycle: open → (house runs + hunter scans) → close: aggregate → post → reveal → hunter root.
import { randomBytes, createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { MODELS, PARAMS, DATA } from './config.mjs';
import { probeSet } from './probes.mjs';
import { listEndpoints } from './llm.mjs';
import { runBatch, rowsFor } from './runner.mjs';
import { evaluate, similarity } from './stats.mjs';
import { dataTree, hunterTree } from './merkle.mjs';
import { P, readJson, writeJson, readRaw, publish } from './store.mjs';
import { budgetLeft } from './budget.mjs';
import { connect, modelKey, providerAddress, independentAddress, registryMap } from './chain.mjs';

const nowSec = () => Math.floor(Date.now() / 1000);
const log = (...a) => console.log('[halmark]', ...a);

export async function currentEpoch() {
  return readJson(P.current());
}

/** Snapshot of every third-party endpoint per model (the maker's own endpoint is the reference, not a target). */
/** Models whose detector check passed (data/validation.json): reference-vs-reference = match and the
 *  different-model control was detected. Only these go into an epoch. */
export async function validatedModels() {
  const v = await readJson(join(DATA, 'validation.json'));
  if (!v?.results) return [];
  const ok = new Set(v.results.filter(r => r.negative.got === 'match' && ['inconclusive', 'mismatch'].includes(r.positive.got)).map(r => r.model));
  return MODELS.filter(m => ok.has(m.label)).map(m => m.id);
}

export async function snapshotTargets({ onlyValidated = false } = {}) {
  const out = [];
  const allowed = onlyValidated ? new Set(await validatedModels()) : null;
  for (const m of MODELS) {
    if (allowed && !allowed.has(m.id)) continue;
    let eps = [];
    try { eps = await listEndpoints(m.id); } catch (e) { log(`skip ${m.id}: ${e.message}`); continue; }
    const refTag = m.reference.via === 'openrouter' ? m.reference.tag : null;
    if (m.reference.via === 'direct' && !process.env[m.reference.keyEnv]) continue; // no reference key → cannot test
    const all = process.env.HALMARK_ALL_VARIANTS === '1';
    const perProvider = new Map();
    for (const e of eps) {
      if (refTag && (e.tag === refTag || e.tag.startsWith(`${refTag}/`))) continue;
      if (all) { out.push({ model: m.id, label: m.label, ...e }); continue; }
      // one endpoint per provider by default: the plainest tag (fewest path parts, then shortest)
      const k = e.provider, cur = perProvider.get(k);
      const rank = x => x.tag.split('/').length * 100 + x.tag.length;
      if (!cur || rank(e) < rank(cur)) perProvider.set(k, e);
    }
    for (const e of perProvider.values()) out.push({ model: m.id, label: m.label, ...e });
  }
  return out;
}

export async function openEpoch({ days = PARAMS.epochDays, targets } = {}) {
  const cur = await currentEpoch();
  if (cur && cur.state === 'open') throw new Error(`epoch ${cur.id} is still open`);
  const seed = randomBytes(32).toString('hex');                 // secret until reveal
  const { json, hash } = probeSet(seed, PARAMS.probesPerEpoch);
  const revealAfter = nowSec() + days * 86400;
  const tgts = targets || await snapshotTargets({ onlyValidated: true });
  if (!tgts.length) throw new Error('no validated model with endpoints: run `npm run engine -- validate 40` first');

  const chain = connect({ write: true });
  let id, chainSeed = null, tx = null;
  if (chain) {
    const rc = await (await chain.book.openEpoch(hash, revealAfter)).wait();
    const ev = rc.logs.map(l => { try { return chain.book.interface.parseLog(l); } catch { return null; } }).find(e => e?.name === 'EpochOpened');
    id = Number(ev.args.epochId); chainSeed = ev.args.seed; tx = rc.hash;
  } else {
    id = (cur?.id || 0) + 1;
  }
  const epoch = { id, hash, revealAfter, openedAt: nowSec(), state: 'open', onchain: !!chain, tx, assignSeed: chainSeed || hash };
  await writeJson(P.probes(id), JSON.parse(json));
  await writeJson(P.targets(id), tgts);
  await writeJson(P.current(), { ...epoch, seed });
  log(`epoch ${id} open · ${tgts.length} targets · reveal after ${new Date(revealAfter * 1000).toISOString()} · ${chain ? 'on-chain ' + tx : 'local only (contracts not deployed)'}`);
  await writeStatus();
  return epoch;
}

async function load(id) {
  const probes = (await readJson(P.probes(id)))?.probes || [];
  const targets = (await readJson(P.targets(id))) || [];
  return { probes, byId: new Map(probes.map(p => [p.id, p])), targets };
}

function order(seed, salt, n) {
  return Array.from({ length: n }, (_, i) => i)
    .map(i => [createHash('sha256').update(`${seed}:${salt}:${i}`).digest().readUInt32BE(0), i])
    .sort((a, b) => a[0] - b[0]).map(x => x[1]);
}

/** Choose the least-covered target and probes this hunter has not run yet (deterministic from the epoch seed). */
export async function assign(epoch, hunter, nProbes) {
  const { probes, targets } = await load(epoch.id);
  if (!targets.length) throw new Error('no targets in this epoch');
  const raw = await readRaw(epoch.id);
  const cover = new Map(targets.map(t => [`${t.model}|${t.tag}`, 0]));
  const mine = new Set();
  const modelOf = new Map(targets.map(t => [t.tag, t.model]));   // older rows may carry model: null
  for (const r of raw) if (r.role === 'target') {
    const k = `${r.model || modelOf.get(r.target)}|${r.target}`; if (cover.has(k)) cover.set(k, cover.get(k) + 1);
    if (r.hunter === hunter) mine.add(`${k}|${r.probeId}`);
  }
  const ranked = targets.map((t, i) => ({ t, c: cover.get(`${t.model}|${t.tag}`), tie: order(epoch.assignSeed, hunter, targets.length).indexOf(i) }))
    .sort((a, b) => a.c - b.c || a.tie - b.tie);
  for (const { t } of ranked) {
    const k = `${t.model}|${t.tag}`;
    const picked = order(epoch.assignSeed, `${hunter}|${k}`, probes.length).map(i => probes[i]).filter(p => !mine.has(`${k}|${p.id}`)).slice(0, nProbes);
    if (picked.length) return { target: t, probes: picked };
  }
  return null;
}

export async function scan(hunter, nProbes = PARAMS.scanProbes) {
  const epoch = await currentEpoch();
  if (!epoch || epoch.state !== 'open') throw new Error('no open epoch');
  if (await budgetLeft() <= 0) throw new Error('Today\'s test budget is used up. Scans reopen tomorrow (UTC).');
  const a = await assign(epoch, hunter, nProbes);
  if (!a) throw new Error('nothing left to assign');
  const recs = await runBatch({ epochId: epoch.id, modelId: a.target.model, target: a.target, probes: a.probes, hunter });
  const valid = recs.filter(r => r.role === 'target' && r.ok).length;
  await writeStatus();
  return { epoch: epoch.id, model: a.target.label, endpoint: a.target.tag, probes: a.probes.length, valid };
}

/** Background coverage by the operator. Counted for statistics, never for hunter rewards or the 3-hunter flag rule. */
export async function houseRun(perTarget = 10) {
  const epoch = await currentEpoch();
  if (!epoch || epoch.state !== 'open') return null;
  const { targets } = await load(epoch.id);
  let n = 0;
  for (const t of targets) {
    if (await budgetLeft() <= 0) { log('daily budget reached; house run paused until tomorrow (UTC)'); break; }
    const a = await assign(epoch, 'house', perTarget).catch(() => null);
    if (!a) break;
    await runBatch({ epochId: epoch.id, modelId: a.target.model, target: a.target, probes: a.probes, hunter: 'house', concurrency: 1 });
    n++;
    if (n >= targets.length) break;
  }
  await writeStatus();
  return n;
}

export async function aggregate(id) {
  const { byId, targets } = await load(id);
  const raw = await readRaw(id);
  const results = [];
  for (const t of targets) {
    const recs = raw.filter(r => r.model === t.model && r.target === t.tag);
    if (!recs.length) continue;
    const ev = evaluate(rowsFor(recs, t.model, t.tag, byId), { seed: `${id}:${t.model}:${t.tag}` });
    const tree = dataTree(recs);
    results.push({ model: t.model, label: t.label, provider: t.provider, tag: t.tag, quantization: t.quantization, ...ev, dataRoot: tree?.root ?? null, tree: tree?.dump() ?? null });
  }
  await writeJson(join(P.epoch(id), 'results.json'), results);
  return results;
}

export async function closeEpoch() {
  const epoch = await currentEpoch();
  if (!epoch || epoch.state !== 'open') throw new Error('no open epoch');
  if (nowSec() < epoch.revealAfter) throw new Error('epoch has not ended yet');
  const results = await aggregate(epoch.id);
  const chain = connect({ write: true });
  // who staked for which endpoint: on-chain Registered events, plus an optional manual file
  const providers = (await readJson(join(DATA, 'providers.json'))) || {};
  if (chain) {
    try {
      const onchain = await registryMap(chain, MODELS.map(m => m.id));
      for (const [m, tags] of Object.entries(onchain)) providers[m] = { ...(providers[m] || {}), ...tags };
    } catch (e) { log(`registry events unavailable: ${e.message}`); }
  }

  for (const r of results) {
    r.providerAddress = providerAddress(providers, r.model, r.tag) || independentAddress(r.tag);
    if (!chain || !r.dataRoot || r.status === 'pending') continue;
    const rc = await (await chain.verdicts.postResult(epoch.id, r.providerAddress, modelKey(r.model), r.dataRoot,
      r.n, Math.min(r.nHunters, 255), r.scoreE6, r.flagged)).wait();
    const ev = rc.logs.map(l => { try { return chain.verdicts.interface.parseLog(l); } catch { return null; } }).find(e => e?.name === 'ResultPosted');
    r.resultId = ev ? Number(ev.args.resultId) : null;
    r.tx = rc.hash;
    r.registered = ev ? ev.args.registered : await chain.registry.isRegistered(r.providerAddress, modelKey(r.model));
    r.settled = !(r.flagged && r.registered);
    log(`posted ${r.label} @ ${r.tag}: ${r.status} #${r.resultId} ${r.tx}`);
  }
  const resultsFile = join(P.epoch(epoch.id), 'results.json');
  await writeJson(resultsFile, results);

  // publish everything needed to recompute the verdicts
  await publish(epoch.id, [[P.probes(epoch.id), 'probes.json'], [P.raw(epoch.id), 'raw.jsonl'], [P.targets(epoch.id), 'targets.json'], [resultsFile, 'results.json']]);
  const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
  if (chain) {
    const uri = `${base}/data/epochs/${epoch.id}/probes.json`;
    const rc = await (await chain.book.revealProbeSet(epoch.id, uri)).wait();
    log(`revealed probe set ${uri} ${rc.hash}`);
  }
  await writeJson(P.current(), { ...epoch, state: 'closed', closedAt: nowSec() });
  await writeStatus();
  return results;
}

/** After slashes: split this epoch's hunter pool by valid probes per hunter and publish proofs. */
export async function hunterRoot(id) {
  const chain = connect({ write: true });
  if (!chain) throw new Error('contracts not deployed');
  const pool = await chain.verdicts.hunterPool(id);
  const points = new Map();
  for (const r of await readRaw(id)) if (r.role === 'target' && r.ok && r.hunter !== 'house') points.set(r.hunter, (points.get(r.hunter) || 0) + 1);
  const t = hunterTree(points, pool);
  if (!t) { log(`epoch ${id}: no pool or no hunters`); return null; }
  await (await chain.verdicts.setHunterRoot(id, t.root)).wait();
  await writeJson(join(P.pub(id), 'claims.json'), { epoch: id, pool: pool.toString(), root: t.root, proofs: t.proofs });
  log(`epoch ${id}: hunter root ${t.root}`);
  return t;
}

/**
 * Settle flagged results of every closed epoch: after the 24h window (no dispute) or a rejected
 * dispute, call slash() (anyone may), then refresh that epoch's hunter root. Cleared disputes are
 * marked settled without a slash. Safe to run on every keeper cycle.
 */
const STATE = ['Posted', 'Disputed', 'Cleared', 'DisputeRejected', 'Slashed'];
export async function settle() {
  const chain = connect({ write: true });
  if (!chain) return [];
  const cur = await currentEpoch();
  const done = [];
  for (let id = 1; id <= (cur?.id || 0); id++) {
    const file = join(P.epoch(id), 'results.json');
    const results = await readJson(file);
    if (!results) continue;
    let changed = false, slashed = false;
    for (const r of results) {
      if (r.settled || r.resultId == null) continue;
      const on = await chain.verdicts.result(r.resultId);
      const state = STATE[Number(on.state)];
      // read the head fresh (ethers caches 'latest' for a few seconds)
      const head = await chain.provider.send('eth_getBlockByNumber', ['latest', false]);
      const windowOver = Number(head.timestamp) > Number(on.postedAt) + 24 * 3600;
      if (state === 'Cleared') { r.settled = true; r.outcome = 'dispute upheld'; changed = true; continue; }
      if (state === 'Slashed') { r.settled = true; r.outcome = 'slashed'; changed = true; slashed = true; continue; }
      if ((state === 'Posted' && windowOver) || state === 'DisputeRejected') {
        const rc = await (await chain.verdicts.slash(r.resultId)).wait();
        r.settled = true; r.outcome = 'slashed'; r.slashTx = rc.hash; changed = true; slashed = true;
        log(`slashed result #${r.resultId} (${r.label} @ ${r.tag}) ${rc.hash}`);
      } else r.outcome = state === 'Disputed' ? 'under dispute' : 'dispute window open';
    }
    if (changed) {
      await writeJson(file, results);
      await publish(id, [[file, 'results.json']]);
      if (slashed) await hunterRoot(id).catch(e => log(`hunter root epoch ${id}: ${e.message}`));
      done.push(id);
    }
  }
  if (done.length) await writeStatus();
  return done;
}

/** Build data/status.json for the web board (real data only). */
export async function writeStatus() {
  const epoch = await currentEpoch();
  if (!epoch) return writeJson(P.status(), { epoch: null, results: [], scanOpen: false });
  const raw = await readRaw(epoch.id);
  const hunters = new Set(raw.filter(r => r.role === 'target' && r.hunter !== 'house').map(r => r.hunter));
  let results;
  if (epoch.state === 'closed') {
    const final = (await readJson(join(P.epoch(epoch.id), 'results.json'))) || [];
    results = final.map(r => ({
      model: r.label, provider: r.provider, tag: r.tag, quantization: r.quantization,
      status: r.status, score: r.scoreE6 / 1e6, p: r.p, probes: r.n, hunters: r.nHunters,
      registered: !!r.registered, dataUri: `/data/epochs/${epoch.id}/raw.jsonl`, tx: r.tx || null,
      resultId: r.resultId ?? null, outcome: r.outcome || null, epoch: epoch.id,
    }));
  } else {
    const { targets, byId } = await load(epoch.id);
    // running numbers from real answers (not a verdict): how often the provider gave exactly the
    // official API's answer, next to how often the official API agreed with itself
    results = targets.map(t => {
      const recs = raw.filter(r => r.role === 'target' && r.model === t.model && r.target === t.tag);
      const rows = rowsFor(raw.filter(r => r.target === t.tag && (r.model === t.model)), t.model, t.tag, byId)
        .filter(r => r.target?.text != null && r.ref1?.text != null && r.ref2?.text != null);
      const same = (a, b) => similarity(a, b).exact;
      const exactVsRef = rows.length ? rows.reduce((s, r) => s + (same(r.target.text, r.ref1.text) + same(r.target.text, r.ref2.text)) / 2, 0) / rows.length : null;
      const refVsRef = rows.length ? rows.reduce((s, r) => s + same(r.ref1.text, r.ref2.text), 0) / rows.length : null;
      return { model: t.label, provider: t.provider, tag: t.tag, quantization: t.quantization, status: 'pending', score: null,
        probes: recs.filter(r => r.ok).length, hunters: new Set(recs.filter(r => r.hunter !== 'house').map(r => r.hunter)).size, registered: false,
        running: { comparedProbes: rows.length, exactVsOfficial: exactVsRef, officialVsItself: refVsRef } };
    }).filter(r => r.probes > 0);
  }
  await writeJson(P.status(), {
    epoch: { id: epoch.id, state: epoch.state, probes: raw.filter(r => r.role === 'target' && r.ok).length, hunters: hunters.size,
      revealAfter: epoch.revealAfter, onchain: epoch.onchain, hash: epoch.hash, openTx: epoch.tx || null, openedAt: epoch.openedAt },
    scanOpen: epoch.state === 'open' && !!process.env.OPENROUTER_API_KEY,
    results,
    updatedAt: new Date().toISOString(),
  });
}

export function hasPublic(id) { return existsSync(P.pub(id)); }
