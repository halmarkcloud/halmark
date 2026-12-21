// Halmark landing: scanline art, live status board, CA bar, and the hunter Scan/Claim flow.
import { scanart, cat, board, apilock, box, icons } from '/scanart.js';

const $ = (s, r = document) => r.querySelector(s);
const esc = (v) => String(v ?? '—').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
// fill these in once the accounts exist; empty links are hidden
const X_URL = 'https://x.com/halmarkcloud';
const GH_URL = 'https://github.com/halmarkcloud/halmark';

/* ---------- art ---------- */
scanart($('#cat'), cat, { cols: 96, rows: 96, seed: 11, streaks: [{ x: 0.62, r0: 2, r1: 34, len: 40, dir: 1, ph: 0.4 }, { x: 0.5, r0: 92, r1: 95, len: 52, dir: 1, ph: 1.2 }] });
scanart($('#art-board'), board, { cols: 60, rows: 52, seed: 3 });
scanart($('#art-api'), apilock, { cols: 96, rows: 50, seed: 5 });
scanart($('#art-box'), box, { cols: 56, rows: 56, seed: 9 });
document.querySelectorAll('canvas[data-icon]').forEach((c, i) => scanart(c, icons[c.dataset.icon], { cols: 20, rows: 20, seed: 20 + i, still: true }));

/* ---------- CA bar (set by the owner in /admin) ---------- */
async function loadSite() {
  const s = await fetch('/api/site').then((r) => r.json()).catch(() => ({}));
  const el = $('#ca');
  if (!s.ca) { el.innerHTML = '<span class="k">CA</span><span class="v">$HALMARK launching soon on Pons</span>'; return; }
  el.innerHTML = `<span class="k">CA</span><button class="v addr" type="button" title="Copy the contract address">${esc(s.ca)}</button><a class="buy" href="https://www.ponsfamily.com/launchpad/${esc(s.ca)}" target="_blank" rel="noopener">Buy on Pons</a>`;
  const b = $('.addr', el);
  b.addEventListener('click', async () => { try { await navigator.clipboard.writeText(s.ca); b.dataset.done = '1'; setTimeout(() => delete b.dataset.done, 1400); } catch {} });
}
for (const [id, u] of [['#x-link', X_URL], ['#gh-link', GH_URL], ['#nav-x', X_URL], ['#nav-gh', GH_URL]]) { const a = $(id); if (u) { a.href = u; a.target = '_blank'; a.rel = 'noopener'; } else a.remove(); }

/* ---------- status board: every endpoint in this epoch, with its result so far ---------- */
const STATUS = { match: ['ok', 'Match'], inconclusive: ['warn', 'Inconclusive'], mismatch: ['bad', 'Does not match'], pending: ['wait', 'Pending'] };
let statusCache = null;
async function loadBoard() {
  const [st, pr] = await Promise.all([
    fetch('/api/status').then((r) => r.json()).catch(() => null),
    fetch('/api/proof').then((r) => r.json()).catch(() => null),
  ]);
  if (!st) return;
  statusCache = st; huntState();
  const e = st.epoch, byTag = new Map((st.results || []).map((r) => [r.tag, r]));
  const targets = pr?.targets?.length ? pr.targets : (st.results || []).map((r) => ({ model: r.model, provider: r.provider, endpoint: r.tag, declaredQuantization: r.quantization }));
  $('#s-prov').textContent = `${targets.length} providers checked`;
  $('#board-eye').textContent = e ? `Epoch ${e.id} · ${e.state === 'open' ? `verdicts on ${new Date(e.revealAfter * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}` : 'closed'}` : 'Next epoch opening soon';
  if (!targets.length) { $('#rows').innerHTML = '<tr><td colspan="6" class="muted">The first epoch has not opened yet. Results appear here as probes come in.</td></tr>'; return; }
  const rank = (t) => { const r = byTag.get(t.endpoint); return r ? -r.probes : 1; };
  $('#rows').innerHTML = targets.slice().sort((a, b) => rank(a) - rank(b)).map((t) => {
    const r = byTag.get(t.endpoint);
    const [cls, label] = STATUS[r?.status] || ['idle', 'Not scanned yet'];
    const same = r?.running?.exactVsOfficial != null ? `${Math.round(r.running.exactVsOfficial * 100)}%` : '—';
    return `<tr><td><b>${esc(t.provider)}</b></td><td>${esc(t.model)}</td><td>${esc(t.declaredQuantization || '—')}</td><td>${r ? r.probes : 0}</td><td>${same}</td><td><span class="pill ${cls}">${label}</span></td></tr>`;
  }).join('');
}

/* ---------- hunters: connect, Scan (signature only), Claim (a transaction the user approves) ---------- */
const CHAIN_HEX = '0x1237'; // 4663 Robinhood Chain
const hunt = { addr: null, claims: [] };
const msg = (t, err = false) => { const m = $('#hunt-msg'); m.textContent = t; m.classList.toggle('err', err); };
function huntState() {
  const open = !!statusCache?.scanOpen;
  $('#run').disabled = !open || !hunt.addr;
  if (!hunt.addr) msg(open ? 'Connect a wallet to run a Scan. Signing is free: no transaction.' : 'Scans open with the next epoch. Signing is free: no transaction.');
}
async function post(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
$('#connect').addEventListener('click', async () => {
  if (!window.ethereum) return msg('No wallet found. Install a browser wallet, then try again.', true);
  try {
    const [a] = await window.ethereum.request({ method: 'eth_requestAccounts' });
    hunt.addr = a; $('#connect').textContent = short(a); huntState();
    msg(statusCache?.scanOpen ? `Connected ${short(a)}. Ready to Scan.` : `Connected ${short(a)}. Scans open with the next epoch.`);
    const c = await fetch(`/api/claims/${a}`).then((r) => r.json()).catch(() => ({ claims: [] }));
    hunt.claims = c.claims || [];
    $('#claim').hidden = !hunt.claims.length;
    if (hunt.claims.length) $('#claim').textContent = `Claim (${hunt.claims.length} epoch${hunt.claims.length > 1 ? 's' : ''})`;
  } catch (e) { msg(e.message || 'Wallet connection cancelled.', true); }
});
$('#run').addEventListener('click', async () => {
  const b = $('#run');
  try {
    b.disabled = true; msg('Sign the message in your wallet. It is free and sends no transaction.');
    const { message } = await post('/api/scan/challenge', { address: hunt.addr });
    const signature = await window.ethereum.request({ method: 'personal_sign', params: [message, hunt.addr] });
    msg('Running your probes on the provider and the official API…');
    const r = await post('/api/scan', { address: hunt.addr, signature });
    msg(`Done: ${r.valid}/${r.probes} probes on ${r.model} via ${r.endpoint}, counted for epoch ${r.epoch}.`);
    loadBoard();
  } catch (e) { msg(e.message || 'Scan failed.', true); } finally { huntState(); }
});
$('#claim').addEventListener('click', async () => {
  try {
    const cfg = await fetch('/api/config').then((r) => r.json());
    if (!cfg.deployed) throw new Error('Contracts are not deployed yet.');
    const { Interface } = await import('https://cdn.jsdelivr.net/npm/ethers@6.14.0/+esm');
    const iface = new Interface(['function claim(uint64 epochId, uint256 cumulativeAmount, bytes32[] proof)']);
    await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CHAIN_HEX }] });
    for (const c of hunt.claims) {
      msg(`Confirm the claim for epoch ${c.epoch} in your wallet…`);
      const hash = await window.ethereum.request({ method: 'eth_sendTransaction', params: [{ from: hunt.addr, to: cfg.verdicts, data: iface.encodeFunctionData('claim', [c.epoch, c.amount, c.proof]) }] });
      msg(`Claim sent: ${short(hash)}`);
    }
  } catch (e) { msg(e.message || 'Claim cancelled.', true); }
});

loadSite(); loadBoard(); setInterval(loadBoard, 60_000);
