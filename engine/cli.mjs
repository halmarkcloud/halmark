#!/usr/bin/env node
// Halmark engine CLI.
//   npm run engine -- targets            list endpoints that would be tested (public data, no key)
//   npm run engine -- probes <seed>      print a probe set + hash (deterministic)
//   npm run engine -- open [days]        open an epoch (on-chain if contracts are deployed)
//   npm run engine -- house [n]          operator coverage run, n probes per target
//   npm run engine -- close              after revealAfter: aggregate, post results, reveal, publish
//   npm run engine -- hunters <epoch>    set the hunter Merkle root after slashes
//   npm run engine -- status             rebuild data/status.json
//   npm run engine -- validate [n]       detector check: reference vs itself, and vs a different model
//   npm run engine -- smoke [model] [n]  real API check: n probes on one target + reference, prints answers and cost
//   npm run engine -- settle             slash flagged results whose window passed, refresh hunter roots
//   npm run engine -- resolve <id> <yes|no>  arbiter: uphold (yes) or reject (no) a dispute; needs ARBITER_KEY
//   npm run engine -- doctor             check setup (never prints secrets)
import { loadEnv, MODELS, chainConfig, PARAMS } from './lib/config.mjs';
loadEnv();
const { probeSet } = await import('./lib/probes.mjs');
const E = await import('./lib/epoch.mjs');

const [cmd, ...args] = process.argv.slice(2);

const cmds = {
  async targets() {
    const t = await E.snapshotTargets();
    for (const m of MODELS) {
      const rows = t.filter(x => x.model === m.id);
      console.log(`\n${m.label}  (reference: ${m.reference.via === 'openrouter' ? 'OpenRouter → ' + m.reference.tag : m.reference.baseUrl})`);
      for (const r of rows) console.log(`  ${r.tag.padEnd(28)} ${r.provider.padEnd(18)} ${r.quantization.padEnd(8)} logprobs:${r.logprobs ? 'y' : 'n'}`);
      if (!rows.length) console.log('  (none: no endpoints, or reference key missing)');
    }
  },
  async probes() {
    const { set, hash } = probeSet(args[0] || 'demo', Number(args[1] || PARAMS.probesPerEpoch));
    console.log(JSON.stringify(set.probes.slice(0, 5), null, 2), `\n… ${set.probes.length} probes\nhash ${hash}`);
  },
  async open() { await E.openEpoch({ days: Number(args[0] || PARAMS.epochDays) }); },
  async house() { console.log(`ran ${await E.houseRun(Number(args[0] || 10))} batches`); },
  async close() {
    const r = await E.closeEpoch();
    for (const x of r) console.log(`${x.label.padEnd(12)} ${x.tag.padEnd(28)} ${x.status.padEnd(12)} n=${x.n} p=${x.p.toFixed(4)} hunters=${x.nHunters}`);
  },
  async hunters() { await E.hunterRoot(Number(args[0])); },
  async smoke() {
    const modelId = args[0] || MODELS[0].id, n = Number(args[1] || 3);
    const { runBatch } = await import('./lib/runner.mjs');
    const t = (await E.snapshotTargets()).find(x => x.model === modelId);
    if (!t) throw new Error(`no target for ${modelId}`);
    const { set } = probeSet(`smoke-${Date.now()}`, n);
    console.log(`smoke: ${modelId} · target ${t.tag} vs reference · ${n} probes`);
    const recs = await runBatch({ epochId: 0, modelId, target: t, probes: set.probes, hunter: 'smoke', persist: false }); // never written to epoch data
    let cost = 0;
    for (const p of set.probes) {
      console.log(`\n${p.id} ${p.kind}: expected ${p.expected}`);
      for (const r of recs.filter(x => x.probeId === p.id)) {
        cost += r.usage?.cost || 0;
        console.log(`  ${r.role.padEnd(6)} ${r.ok ? 'ok ' : 'ERR'} ${String(r.latencyMs).padStart(6)}ms  ${r.ok ? JSON.stringify(r.text).slice(0, 90) : r.error}`);
      }
    }
    console.log(`\ncost reported by OpenRouter: $${cost.toFixed(5)}`);
  },
  async settle() { console.log('settled epochs:', (await E.settle()).join(', ') || 'none'); },
  async resolve() {
    const { connect } = await import('./lib/chain.mjs');
    const { Wallet } = await import('ethers');
    const c = connect();
    if (!c) throw new Error('contracts not deployed');
    if (!process.env.ARBITER_KEY) throw new Error('ARBITER_KEY missing');
    const v = c.verdicts.connect(new Wallet(process.env.ARBITER_KEY, c.provider));
    const rc = await (await v.resolve(Number(args[0]), args[1] === 'yes')).wait();
    console.log(`resolved #${args[0]} upheld=${args[1] === 'yes'} ${rc.hash}`);
  },
  async status() { await E.writeStatus(); console.log('data/status.json written'); },
  async validate() { await (await import('./validate.mjs')).validate(Number(args[0] || 40), args[1] || null); },
  async doctor() {
    const ok = v => (v ? 'ok ' : '—  ');
    const cfg = chainConfig();
    console.log('Keys (values never shown)');
    console.log(`  ${ok(process.env.OPENROUTER_API_KEY)} OPENROUTER_API_KEY   needed for every test`);
    for (const m of MODELS.filter(m => m.reference.via === 'direct')) console.log(`  ${ok(process.env[m.reference.keyEnv])} ${m.reference.keyEnv.padEnd(20)} reference for ${m.label} (optional)`);
    console.log(`  ${ok(process.env.AGGREGATOR_KEY)} AGGREGATOR_KEY       posts epochs/results on-chain (after deploy)`);
    console.log(`  ${ok(process.env.PUBLIC_BASE_URL)} PUBLIC_BASE_URL      used in the reveal URI`);
    console.log(`Contracts: ${cfg.deployed ? `deployed · registry ${cfg.providerRegistry}` : 'not deployed yet (engine runs in local-only mode)'}`);
    try {
      const t = await E.snapshotTargets();
      console.log(`OpenRouter public endpoints reachable: ${t.length} targets in scope`);
    } catch (e) { console.log(`OpenRouter unreachable: ${e.message}`); }
    const cur = await E.currentEpoch();
    console.log(`Epoch: ${cur ? `#${cur.id} ${cur.state}` : 'none yet'}`);
  },
};

if (!cmds[cmd]) { console.log('commands:', Object.keys(cmds).join(', ')); process.exit(cmd ? 1 : 0); }
try { await cmds[cmd](); } catch (e) { console.error('error:', e.message); process.exit(1); }
