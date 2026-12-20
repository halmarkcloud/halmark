// End to end against a local chain (not part of `npm test`):
//   cd chain && npx hardhat node --port 8546            (terminal 1)
//   cd chain && npx hardhat run scripts/deploy-local.cjs --network localhost
//   node engine/test/chain.e2e.mjs
// A fake OpenRouter stands in for the providers. Two providers stake (one honest, one serving a different
// model), three hunters scan, the epoch closes on chain, the fake one is slashed after 24h and hunters claim.
import http from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { JsonRpcProvider, Wallet, Contract, id as hashId, keccak256, toUtf8Bytes } from 'ethers';

const RPC = process.env.LOCAL_RPC || 'http://127.0.0.1:8546';
const KEYS = { // Hardhat's public test accounts: never use on a real network
  aggregator: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  fakeProv: '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a',
  honestProv: '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba',
  h1: '0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e',
  h2: '0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356',
  h3: '0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97',
};
const log = (...a) => console.log('•', ...a);
const ok = (c, m) => { if (!c) { console.error('FAILED:', m); process.exit(1); } log('ok ', m); };

// ---- fake OpenRouter
const h = (s) => createHash('sha256').update(s).digest('hex');
const mock = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
  res.setHeader('content-type', 'application/json');
  if (req.url.includes('/endpoints')) return res.end(JSON.stringify({ data: { endpoints: ['moonshotai', 'honest-a', 'fake-c'].map((tag) => ({ tag, provider_name: tag, quantization: 'fp8', supported_parameters: [], status: 0 })) } }));
  const j = JSON.parse(b), tag = j.provider?.only?.[0], p = j.messages[0].content;
  res.end(JSON.stringify({ id: 'g', provider: tag, model: j.model, choices: [{ message: { content: tag === 'fake-c' ? `other model ${h('x' + p).slice(0, 6)}` : `answer ${h(p).slice(0, 10)}` } }], usage: { cost: 0 } }));
}); });
await new Promise((r) => mock.listen(0, '127.0.0.1', r));

const dir = mkdtempSync(join(tmpdir(), 'halmark-e2e-'));
Object.assign(process.env, { HALMARK_DATA: dir, OPENROUTER_BASE: `http://127.0.0.1:${mock.address().port}`, OPENROUTER_API_KEY: 'test', CHAIN_ID: '31337', RPC_URL: RPC, AGGREGATOR_KEY: KEYS.aggregator, PUBLIC_BASE_URL: 'http://localhost' });
writeFileSync(join(dir, 'validation.json'), JSON.stringify({ results: [{ model: 'Kimi K3', negative: { got: 'match' }, positive: { got: 'inconclusive' } }] }));

const { chainConfig } = await import('../lib/config.mjs');
const E = await import('../lib/epoch.mjs');
const cfg = chainConfig();
ok(cfg.deployed, `deploy-31337.json found: verdicts ${cfg.verdicts}`);
const rpc = new JsonRpcProvider(RPC, 31337, { staticNetwork: true });
const W = Object.fromEntries(Object.entries(KEYS).map(([k, v]) => [k, new Wallet(v, rpc)]));
const usdg = new Contract(cfg.usdg, ['function mint(address,uint256)', 'function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)'], W.aggregator);
const regAbi = ['function register(bytes32,string,uint256)', 'function badge(address,bytes32) view returns (uint8,uint256,uint64)'];
const verAbi = ['function claim(uint64,uint256,bytes32[])', 'function hunterPool(uint64) view returns (uint256)', 'function resultCount() view returns (uint256)'];
const bookAbi = ['function epoch(uint64) view returns (tuple(bytes32 probeSetHash,bytes32 seed,uint64 openedAt,uint64 revealAfter,string revealUri))'];
const MODEL = hashId('moonshotai/kimi-k3'), U = (n) => BigInt(n) * 10n ** 6n;

// ---- providers stake
for (const [w, tag] of [[W.fakeProv, 'fake-c'], [W.honestProv, 'honest-a']]) {
  await (await usdg.mint(w.address, U(1000))).wait();
  await (await usdg.connect(w).approve(cfg.providerRegistry, U(1000))).wait();
  await (await new Contract(cfg.providerRegistry, regAbi, w).register(MODEL, tag, U(1000))).wait();
}
log('two providers staked 1000 USDG each (fake-c, honest-a)');

// ---- epoch on chain
const ep = await E.openEpoch({ days: 25 / 86400 });
ok(ep.onchain && ep.tx, `epoch ${ep.id} opened on chain ${ep.tx.slice(0, 12)}…`);
const onBook = await new Contract(cfg.epochBook, bookAbi, rpc).epoch(ep.id);
ok(onBook.probeSetHash === ep.hash, 'probe-set hash locked on chain before any probe');
for (let round = 0; round < 6; round++) for (const k of ['h1', 'h2', 'h3']) await E.scan(W[k].address.toLowerCase());
await E.houseRun(230);
log('3 hunters × 6 scans + house coverage done');
await new Promise((r) => setTimeout(r, Math.max(0, ep.revealAfter * 1000 - Date.now()) + 3000));
await rpc.send('evm_mine', []);
const results = await E.closeEpoch();
const R = Object.fromEntries(results.map((r) => [r.tag, r]));
ok(R['fake-c'].status === 'mismatch' && R['fake-c'].flagged && R['fake-c'].registered, `fake-c flagged on chain: p=${R['fake-c'].p.toExponential(2)}, n=${R['fake-c'].n}, hunters=${R['fake-c'].nHunters}`);
ok(R['honest-a'].status === 'match', `honest-a matches (p=${R['honest-a'].p.toFixed(3)})`);
const [st] = await new Contract(cfg.providerRegistry, regAbi, rpc).badge(W.honestProv.address, MODEL);
ok(Number(st) === 1, 'honest provider badge = matched');
ok((await new Contract(cfg.epochBook, bookAbi, rpc).epoch(ep.id)).revealUri.endsWith('/probes.json'), 'probe set revealed on chain');
const pubProbes = readFileSync(join(dir, 'public', 'epochs', String(ep.id), 'probes.json'), 'utf8');
ok(keccak256(toUtf8Bytes(JSON.stringify(JSON.parse(pubProbes)))) === ep.hash, 'published probes match the on-chain hash');

// ---- settle: no slash inside the 24h window, then slash + hunter root
await E.settle();
ok(Number(await new Contract(cfg.verdicts, verAbi, rpc).hunterPool(ep.id)) === 0, 'no slash while the dispute window is open');
await rpc.send('evm_increaseTime', [86401]); await rpc.send('evm_mine', []);
await E.settle();
const pool = await new Contract(cfg.verdicts, verAbi, rpc).hunterPool(ep.id);
ok(pool === U(100), `fake provider slashed 200 USDG, hunter pool ${Number(pool) / 1e6} USDG`);
const [fst, fstake] = await new Contract(cfg.providerRegistry, regAbi, rpc).badge(W.fakeProv.address, MODEL);
ok(Number(fst) === 3 && fstake === U(800), 'fake provider badge = slashed, stake 800 left');

// ---- hunters claim
const claims = JSON.parse(readFileSync(join(dir, 'public', 'epochs', String(ep.id), 'claims.json'), 'utf8'));
let paid = 0n;
for (const k of ['h1', 'h2', 'h3']) {
  const c = claims.proofs[W[k].address.toLowerCase()]; if (!c) continue;
  const before = await usdg.balanceOf(W[k].address);
  await (await new Contract(cfg.verdicts, verAbi, W[k]).claim(ep.id, c.amount, c.proof)).wait();
  paid += (await usdg.balanceOf(W[k].address)) - before;
}
ok(paid > 0n && paid <= pool, `hunters claimed ${Number(paid) / 1e6} USDG of the ${Number(pool) / 1e6} pool`);
mock.close();
log('end to end: PASS');
