// Site admin: the owner wallet (ADMIN_ADDRESS) signs in and can
//  - paste API keys (OpenRouter, optional Z.ai / DeepSeek): kept in data/secrets.json (mode 600), never shown again,
//  - publish the token CA shown on the site (checked on chain first).
// It cannot touch epochs, verdicts or contract roles.
import { randomBytes, createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { verifyMessage, getAddress, isAddress, JsonRpcProvider, Contract } from 'ethers';
import { DATA, OPENROUTER, SECRET_KEYS, chainConfig } from './config.mjs';

const ADMIN = () => (isAddress(process.env.ADMIN_ADDRESS || '') ? getAddress(process.env.ADMIN_ADDRESS) : '');
export const adminEnabled = () => !!ADMIN();
const SECRETS = () => join(DATA, 'secrets.json');
const SITE = () => join(DATA, 'site.json');
const sha = (s) => createHash('sha256').update(s).digest('hex');

// ---- wallet sign-in: one-time message bound to this site's origin, 5 minutes, single use
export const signInMessage = (origin, ts) => `Sign in to the admin of ${origin}\nThis does not send a transaction or cost gas.\nTime: ${ts}`;
const usedSigs = new Map();
export function walletSignIn(origin, ts, signature) {
  const admin = ADMIN();
  if (!admin) return { ok: false, error: 'No admin wallet is set on this server (ADMIN_ADDRESS).' };
  if (typeof ts !== 'number' || typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signature)) return { ok: false, error: 'Bad signature.' };
  const now = Date.now();
  if (Math.abs(now - ts) > 5 * 60_000) return { ok: false, error: 'That signature is more than 5 minutes old, or your clock is off. Sign again.' };
  for (const [k, exp] of usedSigs) if (exp < now) usedSigs.delete(k);
  if (usedSigs.has(signature.toLowerCase())) return { ok: false, error: 'That signature was already used. Sign again.' };
  let signer = '';
  try { signer = verifyMessage(signInMessage(origin, ts), signature); } catch { /* unreadable */ }
  if (!signer) return { ok: false, error: 'The wallet returned a signature that could not be read. Sign again.' };
  if (signer !== admin) return { ok: false, error: `Signed by ${signer.slice(0, 6)}…${signer.slice(-4)}, but the admin wallet is ${admin.slice(0, 6)}…${admin.slice(-4)}. Switch accounts and sign again.` };
  usedSigs.set(signature.toLowerCase(), now + 10 * 60_000);
  return { ok: true };
}

// ---- sessions (in memory: a restart signs the admin out)
const COOKIE = 'hmadmin', TTL = 8 * 3600_000, sessions = new Map();
export function newSession() {
  const t = randomBytes(32).toString('base64url'), now = Date.now();
  for (const [k, exp] of sessions) if (exp < now) sessions.delete(k);
  sessions.set(sha(t), now + TTL);
  return t;
}
const tokenOf = (req) => String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]+)`))?.[1];
export const isAdmin = (req) => { const t = tokenOf(req); return !!t && (sessions.get(sha(t)) || 0) > Date.now(); };
export const endSession = (req) => { const t = tokenOf(req); if (t) sessions.delete(sha(t)); };
export const sessionCookie = (t, secure) => `${COOKIE}=${t}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${TTL / 1000}${secure ? '; Secure' : ''}`;
export const clearCookie = (secure) => `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;

// ---- API keys
const FORMAT = {
  OPENROUTER_API_KEY: /^sk-or-v1-[0-9a-f]{64}$/,
  ZAI_API_KEY: /^[A-Za-z0-9._-]{16,200}$/,
  DEEPSEEK_API_KEY: /^sk-[A-Za-z0-9]{16,200}$/,
};
const readSecrets = () => { try { return JSON.parse(readFileSync(SECRETS(), 'utf8')); } catch { return {}; } };

/** Which keys are set, showing only the last 4 characters. */
export function keyState() {
  const s = readSecrets();
  return Object.fromEntries(SECRET_KEYS.map((k) => { const v = s[k] || process.env[k] || ''; return [k, v ? { set: true, last4: v.slice(-4), from: s[k] ? 'panel' : '.env' } : { set: false }]; }));
}

/** Checks an OpenRouter key with OpenRouter itself before saving it. */
async function checkOpenRouter(key) {
  const r = await fetch(`${OPENROUTER}/key`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (!r) throw new Error('Could not reach OpenRouter to check the key. Try again.');
  if (r.status === 401 || r.status === 403) throw new Error('OpenRouter refused this key. Check that you copied it whole and that it is not deleted.');
  if (!r.ok) throw new Error(`OpenRouter answered ${r.status} while checking the key. Try again.`);
  const d = (await r.json().catch(() => ({})))?.data || {};
  return { limit: d.limit ?? null, usage: d.usage ?? null };
}

/** value "" removes the key. Returns the new state. */
export async function saveKey(name, value) {
  if (!SECRET_KEYS.includes(name)) throw new Error('Unknown key.');
  const v = String(value ?? '').trim();
  const s = readSecrets();
  let info = null;
  if (v) {
    if (!FORMAT[name].test(v)) throw new Error(name === 'OPENROUTER_API_KEY' ? 'An OpenRouter key looks like sk-or-v1- followed by 64 characters.' : 'That does not look like an API key.');
    if (name === 'OPENROUTER_API_KEY') info = await checkOpenRouter(v);
    s[name] = v; process.env[name] = v;
  } else { delete s[name]; delete process.env[name]; }
  mkdirSync(DATA, { recursive: true });
  writeFileSync(SECRETS(), JSON.stringify(s, null, 2), { mode: 0o600 });
  try { chmodSync(SECRETS(), 0o600); } catch { /* not on every filesystem */ }
  return { keys: keyState(), checked: info };
}

// ---- token CA shown on the site
export const getSite = () => { try { return JSON.parse(readFileSync(SITE(), 'utf8')); } catch { return { ca: '', ticker: '', updated: null }; } };
export async function readToken(address) {
  if (!isAddress(address)) throw new Error('A CA is 0x followed by 40 characters.');
  const c = chainConfig();
  const p = new JsonRpcProvider(c.rpc, c.chainId, { staticNetwork: true, batchMaxCount: 1 });
  if ((await p.getCode(address)) === '0x') throw new Error('There is no contract at this address on Robinhood Chain.');
  const t = new Contract(address, ['function name() view returns (string)', 'function symbol() view returns (string)', 'function decimals() view returns (uint8)', 'function totalSupply() view returns (uint256)'], p);
  try {
    const [name, symbol, decimals, supply] = await Promise.all([t.name(), t.symbol(), t.decimals(), t.totalSupply()]);
    return { ca: getAddress(address), name, symbol, decimals: Number(decimals), supply: (supply / 10n ** BigInt(decimals)).toString() };
  } catch { throw new Error('This contract is not a token (no name, symbol or supply).'); }
}
export async function saveSite(ca) {
  const v = String(ca ?? '').trim();
  const site = v ? { ...(await readToken(v)), updated: Date.now() } : { ca: '', ticker: '', updated: Date.now() };
  if (v) site.ticker = '$' + site.symbol;
  mkdirSync(DATA, { recursive: true });
  writeFileSync(SITE(), JSON.stringify(site, null, 2));
  return site;
}
