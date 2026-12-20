// Engine tests against a local OpenRouter stand-in: no real API calls, no real data.
//   node --test engine/test/*.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { keccak256, toUtf8Bytes, Wallet } from 'ethers';

// ---- a fake OpenRouter: honest endpoints answer like the maker, "fake-c" answers like a different model
const h = (s) => createHash('sha256').update(s).digest('hex');
const honest = (prompt) => `answer ${h(prompt).slice(0, 10)}`;
const fake = (prompt) => `different model says ${h('other:' + prompt).slice(0, 6)}`;
const ENDPOINTS = [
  { tag: 'moonshotai', provider_name: 'Moonshot AI', quantization: 'unknown' },
  { tag: 'honest-a', provider_name: 'Honest A', quantization: 'fp8' },
  { tag: 'honest-b/fp4', provider_name: 'Honest B', quantization: 'fp4' },
  { tag: 'fake-c', provider_name: 'Fake C', quantization: 'fp4' },
];
let calls = 0;
const mock = http.createServer((req, res) => {
  let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/key')) { const good = req.headers.authorization === 'Bearer sk-or-v1-' + 'a'.repeat(64); res.statusCode = good ? 200 : 401; return res.end(JSON.stringify(good ? { data: { limit: 10, usage: 0 } } : { error: { message: 'bad key' } })); }
    if (req.url.includes('/endpoints')) return res.end(JSON.stringify({ data: { endpoints: ENDPOINTS.map((e) => ({ ...e, supported_parameters: [], status: 0 })) } }));
    const b = JSON.parse(body || '{}'); calls++;
    const tag = b.provider?.only?.[0] || 'auto', prompt = b.messages[0].content;
    const text = tag === 'fake-c' ? fake(prompt) : honest(prompt);
    res.end(JSON.stringify({ id: 'gen-' + calls, provider: tag, model: b.model, choices: [{ message: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 6, cost: 0.0001 } }));
  });
});

let E, stats, probes, dir;
const admin = Wallet.createRandom();
before(async () => {
  await new Promise((ok) => mock.listen(0, '127.0.0.1', ok));
  dir = mkdtempSync(join(tmpdir(), 'halmark-test-'));
  process.env.HALMARK_DATA = dir;
  process.env.OPENROUTER_BASE = `http://127.0.0.1:${mock.address().port}`;
  process.env.OPENROUTER_API_KEY = 'test-key';
  process.env.CHAIN_ID = '999999';
  process.env.ADMIN_ADDRESS = admin.address;            // no deploy file for this chain: epochs run local only
  probes = await import('../lib/probes.mjs');
  stats = await import('../lib/stats.mjs');
  E = await import('../lib/epoch.mjs');
});
after(() => mock.close());

test('probe sets are deterministic per seed and the hash is keccak256 of the published JSON', () => {
  const a = probes.probeSet('seed-1', 300), b = probes.probeSet('seed-1', 300), c = probes.probeSet('seed-2', 300);
  assert.equal(a.set.probes.length, 300);
  assert.equal(a.hash, b.hash);
  assert.notEqual(a.hash, c.hash);
  assert.equal(a.hash, keccak256(toUtf8Bytes(a.json)));
  const m = a.set.probes.find((p) => p.kind === 'multiply');
  const [x, y] = m.prompt.match(/(\d+) × (\d+)/).slice(1).map(Number);
  assert.equal(m.expected, String(x * y));
});

test('statistics: same model → match; a different model → small p; a flag needs 200+ probes and 3+ hunters', () => {
  const rows = (n, f, hunters = ['h1']) => Array.from({ length: n }, (_, i) => {
    const p = `probe ${i}`;
    return { probeId: `p${i}`, expected: null, target: { text: f(p), hunter: hunters[i % hunters.length] }, ref1: { text: honest(p) }, ref2: { text: honest(p) } };
  });
  assert.equal(stats.evaluate(rows(10, honest)).status, 'pending');
  const same = stats.evaluate(rows(60, honest));
  assert.equal(same.status, 'match');
  const diff = stats.evaluate(rows(60, fake));
  assert.ok(diff.p < 0.001, `p=${diff.p}`);
  assert.equal(diff.status, 'inconclusive', 'too few probes and hunters to flag');
  assert.equal(stats.evaluate(rows(240, fake, ['h1', 'h2'])).status, 'inconclusive', 'two hunters are not enough');
  const flag = stats.evaluate(rows(240, fake, ['h1', 'h2', 'h3']));
  assert.equal(flag.status, 'mismatch');
  assert.equal(flag.flagged, true);
  assert.equal(stats.normalize('1,054,633.'), '1054633');
});

test('epoch: open → hunters scan + house coverage → close; the fake endpoint stands out, data is published', async () => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'validation.json'), JSON.stringify({ at: 'test', results: [{ model: 'Kimi K3', negative: { got: 'match' }, positive: { got: 'inconclusive' } }] }));
  const targets = await E.snapshotTargets({ onlyValidated: true });
  assert.deepEqual(targets.map((t) => t.tag).sort(), ['fake-c', 'honest-a', 'honest-b/fp4'], 'the maker endpoint is the reference, not a target');

  const ep = await E.openEpoch({ days: 8 / 86400 });     // ends in eight seconds
  assert.equal(ep.onchain, false);
  const cur = JSON.parse(readFileSync(join(dir, 'epochs', 'current.json'), 'utf8'));
  assert.ok(cur.seed && cur.hash, 'the seed stays server side until the reveal');

  for (const hunter of ['0xaaa', '0xbbb', '0xccc']) {
    const s = await E.scan(hunter);
    assert.equal(s.probes, 5);
    assert.equal(s.valid, 5);
  }
  await E.houseRun(40);
  const status = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'));
  assert.equal(status.epoch.state, 'open');
  assert.equal(status.results.length, 3);
  const fakeRow = status.results.find((r) => r.tag === 'fake-c'), honestRow = status.results.find((r) => r.tag === 'honest-a');
  assert.equal(fakeRow.running.exactVsOfficial, 0);
  assert.equal(honestRow.running.exactVsOfficial, 1);

  await assert.rejects(E.closeEpoch(), /has not ended/);
  await new Promise((r) => setTimeout(r, Math.max(0, ep.revealAfter * 1000 - Date.now()) + 1200));
  const results = await E.closeEpoch();
  const byTag = Object.fromEntries(results.map((r) => [r.tag, r]));
  assert.equal(byTag['honest-a'].status, 'match');
  assert.ok(byTag['fake-c'].p < 0.01, `fake p=${byTag['fake-c'].p}`);
  assert.notEqual(byTag['fake-c'].status, 'match');
  assert.ok(byTag['fake-c'].dataRoot?.startsWith('0x'));

  const pub = join(dir, 'public', 'epochs', String(ep.id));
  for (const f of ['probes.json', 'raw.jsonl', 'results.json', 'targets.json']) assert.ok(existsSync(join(pub, f)), f);
  // anyone can check the revealed set against the hash locked at opening
  assert.equal(keccak256(toUtf8Bytes(JSON.stringify(JSON.parse(readFileSync(join(pub, 'probes.json'), 'utf8'))))), ep.hash);
  assert.equal(JSON.parse(readFileSync(join(dir, 'epochs', 'current.json'), 'utf8')).state, 'closed');
});

test('the daily budget stops scans', async () => {
  writeFileSync(join(dir, 'validation.json'), JSON.stringify({ at: 'test', results: [{ model: 'Kimi K3', negative: { got: 'match' }, positive: { got: 'inconclusive' } }] }));
  await E.openEpoch({ days: 1 });
  process.env.DAILY_BUDGET_USD = '0.000001';
  await E.scan('0xddd').catch(() => {});                // first scan spends past the tiny budget
  await assert.rejects(E.scan('0xeee'), /budget is used up/);
  delete process.env.DAILY_BUDGET_USD;
});

test('admin: only the admin wallet signs in, once per signature; API keys are checked, stored privately and never shown', async () => {
  const A = await import('../lib/admin.mjs');
  const origin = 'https://example.test', ts = Date.now();
  const sig = await admin.signMessage(A.signInMessage(origin, ts));
  assert.equal(A.walletSignIn(origin, ts, sig).ok, true);
  assert.match(A.walletSignIn(origin, ts, sig).error, /already used/);
  const other = Wallet.createRandom();
  assert.match(A.walletSignIn(origin, ts + 1, await other.signMessage(A.signInMessage(origin, ts + 1))).error, /admin wallet is/);
  assert.match(A.walletSignIn(origin, ts - 6 * 60_000, await admin.signMessage(A.signInMessage(origin, ts - 6 * 60_000))).error, /5 minutes/);
  assert.match(A.walletSignIn(origin, ts + 2, await admin.signMessage(A.signInMessage('https://phish.test', ts + 2))).error, /admin wallet is/);

  delete process.env.OPENROUTER_API_KEY;
  await assert.rejects(A.saveKey('OPENROUTER_API_KEY', 'hello'), /sk-or-v1-/);
  await assert.rejects(A.saveKey('OPENROUTER_API_KEY', 'sk-or-v1-' + 'b'.repeat(64)), /refused this key/);
  const good = 'sk-or-v1-' + 'a'.repeat(64);
  const out = await A.saveKey('OPENROUTER_API_KEY', good);
  assert.deepEqual(out.keys.OPENROUTER_API_KEY, { set: true, last4: 'aaaa', from: 'panel' });
  assert.equal(process.env.OPENROUTER_API_KEY, good);
  assert.ok(!JSON.stringify(A.keyState()).includes(good), 'the state never contains the key');
  // a fresh process (the keeper) picks it up from data/secrets.json
  delete process.env.OPENROUTER_API_KEY;
  (await import('../lib/config.mjs')).loadSecrets();
  assert.equal(process.env.OPENROUTER_API_KEY, good);
  await A.saveKey('OPENROUTER_API_KEY', '');
  assert.equal(A.keyState().OPENROUTER_API_KEY.set, false);
  process.env.OPENROUTER_API_KEY = 'test-key';
});
