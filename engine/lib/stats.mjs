// Open, deterministic statistics. Compares target-vs-reference with the natural
// reference-vs-reference variation (two reference samples per probe).
import { createHash } from 'node:crypto';
import { PARAMS } from './config.mjs';

export const STATS_VERSION = 'halmark-stats/3';

export function normalize(s) {
  return String(s ?? '')
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/```[a-z]*\n?|```/gi, '')
    .trim().toLowerCase()
    .replace(/(\d),(?=\d{3}\b)/g, '$1')           // 1,054,633 → 1054633 (formatting, not content)
    .replace(/[.!。]+$/g, '')
    .replace(/\s+/g, ' ');
}

const tokens = s => normalize(s).split(/\s+/).filter(Boolean);

/** fraction of the first n whitespace tokens that agree position by position */
export function prefixMatch(a, b, n = 8) {
  const x = tokens(a).slice(0, n), y = tokens(b).slice(0, n);
  const len = Math.max(x.length, y.length);
  if (!len) return 1;
  let same = 0; for (let i = 0; i < len; i++) if (x[i] !== undefined && x[i] === y[i]) same++;
  return same / len;
}

/** cosine similarity of character 3-gram count vectors (deterministic, no external API) */
export function cosine3(a, b) {
  const grams = s => { const t = ` ${normalize(s)} `, m = new Map(); for (let i = 0; i < t.length - 2; i++) { const g = t.slice(i, i + 3); m.set(g, (m.get(g) || 0) + 1); } return m; };
  const A = grams(a), B = grams(b);
  let dot = 0, na = 0, nb = 0;
  for (const [g, v] of A) { na += v * v; if (B.has(g)) dot += v * B.get(g); }
  for (const v of B.values()) nb += v * v;
  return na && nb ? dot / Math.sqrt(na * nb) : (na === nb ? 1 : 0);
}

export function similarity(a, b) {
  const exact = normalize(a) === normalize(b) ? 1 : 0;
  return { exact, prefix: prefixMatch(a, b), cos: cosine3(a, b), s: (exact + prefixMatch(a, b) + cosine3(a, b)) / 3 };
}

/** mean |Δ logprob| over aligned tokens with the same text, when both sides have logprobs */
export function logprobGap(a, b) {
  if (!a?.length || !b?.length) return null;
  let sum = 0, n = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i].t === b[i].t) { sum += Math.abs(a[i].lp - b[i].lp); n++; }
  return n ? sum / n : null;
}

function seeded(seedStr) {
  let h = createHash('sha256').update(seedStr).digest().readUInt32LE(0) || 1;
  return () => { h ^= h << 13; h >>>= 0; h ^= h >>> 17; h ^= h << 5; h >>>= 0; return h / 4294967296; };
}

/** one-sided paired sign-flip permutation test: H1 mean(d) > 0 */
export function permutationP(d, iters = PARAMS.permutations, seed = 'halmark') {
  const n = d.length; if (!n) return 1;
  const obs = d.reduce((s, x) => s + x, 0) / n;
  const r = seeded(`${STATS_VERSION}:${seed}`);
  let ge = 0;
  for (let k = 0; k < iters; k++) {
    let s = 0; for (let i = 0; i < n; i++) s += r() < 0.5 ? -d[i] : d[i];
    if (s / n >= obs - 1e-12) ge++;
  }
  return (ge + 1) / (iters + 1);
}

/**
 * Deterministic text embedding: hashed word uni/bi-grams + character 3-grams into 256 dims,
 * L2-normalised. No external model, so anyone can recompute it bit for bit.
 */
export const EMBED_DIM = 256;
export function embed(text) {
  const v = new Float64Array(EMBED_DIM);
  const t = normalize(text);
  const add = (s, w) => { const h = createHash('md5').update(s).digest(); v[h.readUInt16LE(0) % EMBED_DIM] += (h[2] & 1 ? 1 : -1) * w; };
  const words = t.split(' ').filter(Boolean);
  words.forEach((w, i) => { add(`w:${w}`, 1); if (i) add(`b:${words[i - 1]} ${w}`, 1); });
  const p = ` ${t} `; for (let i = 0; i < p.length - 2; i++) add(`c:${p.slice(i, i + 3)}`, 0.5);
  let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1;
  for (let i = 0; i < EMBED_DIM; i++) v[i] /= n;
  return v;
}

/**
 * Embedding test (linear-kernel MMD on paired answers): statistic = ||mean(e_target − e_ref)||².
 * Under H0 (same model) target and reference answers are exchangeable per probe, so the null is
 * built by randomly swapping each pair (sign flips).
 */
export function embeddingP(pairs, iters = 4000, seed = 'halmark') {
  const n = pairs.length; if (!n) return { p: 1, stat: 0 };
  const D = pairs.map(([a, b]) => { const x = embed(a), y = embed(b); const d = new Float64Array(EMBED_DIM); for (let i = 0; i < EMBED_DIM; i++) d[i] = x[i] - y[i]; return d; });
  const stat = signs => { const m = new Float64Array(EMBED_DIM); for (let k = 0; k < n; k++) { const s = signs ? signs[k] : 1, d = D[k]; for (let i = 0; i < EMBED_DIM; i++) m[i] += s * d[i]; } let q = 0; for (let i = 0; i < EMBED_DIM; i++) q += (m[i] / n) ** 2; return q; };
  const obs = stat(null);
  const r = seeded(`${STATS_VERSION}:emb:${seed}`);
  const signs = new Int8Array(n);
  let ge = 0;
  for (let k = 0; k < iters; k++) { for (let i = 0; i < n; i++) signs[i] = r() < 0.5 ? -1 : 1; if (stat(signs) >= obs - 1e-15) ge++; }
  return { p: (ge + 1) / (iters + 1), stat: obs };
}

const isRight = (text, expected) => expected != null && normalize(text) === normalize(expected);

/**
 * rows: [{ probeId, expected, target:{text,logprobs,hunter}, ref1:{text,logprobs}, ref2:{text,logprobs} }]
 * Only rows where all three calls succeeded are used.
 */
export function evaluate(rows, { seed = 'halmark' } = {}) {
  const ok = rows.filter(r => r.target?.text != null && r.ref1?.text != null && r.ref2?.text != null);
  const d = [], gaps = [];
  let exactTR = 0, exactRR = 0, rightT = 0, rightR = 0, withExp = 0;
  const hunters = new Set();
  for (const r of ok) {
    const t1 = similarity(r.target.text, r.ref1.text), t2 = similarity(r.target.text, r.ref2.text), rr = similarity(r.ref1.text, r.ref2.text);
    d.push(rr.s - (t1.s + t2.s) / 2);
    exactTR += (t1.exact + t2.exact) / 2; exactRR += rr.exact;
    const g = logprobGap(r.target.logprobs, r.ref1.logprobs); if (g != null) gaps.push(g);
    if (r.expected != null) { withExp++; rightT += isRight(r.target.text, r.expected); rightR += isRight(r.ref1.text, r.expected); }
    if (r.target.hunter) hunters.add(r.target.hunter);
  }
  const n = ok.length;
  const mean = n ? d.reduce((s, x) => s + x, 0) / n : 0;
  const pSim = n ? permutationP(d, PARAMS.permutations, seed) : 1;
  const emb = n ? embeddingP(ok.map(r => [r.target.text, r.ref1.text]), 4000, seed) : { p: 1, stat: 0 };
  // two tests on the same data → Bonferroni: a flag needs the stricter combined bar
  const p = Math.min(1, 2 * Math.min(pSim, emb.p));
  const nHunters = [...hunters].filter(h => h !== 'house').length;

  let status;
  if (n < PARAMS.minProbesForVerdict) status = 'pending';
  else if (p < PARAMS.pMismatch && n >= PARAMS.minProbesToFlag && nHunters >= PARAMS.minHuntersToFlag) status = 'mismatch';
  else if (p < PARAMS.pInconclusive) status = 'inconclusive';
  else status = 'match';

  return {
    version: STATS_VERSION,
    n, p, pSimilarity: pSim, pEmbedding: emb.p, embeddingStat: emb.stat, status,
    flagged: status === 'mismatch',
    scoreE6: Math.round(mean * 1e6),
    meanGap: mean,
    exactTargetVsRef: n ? exactTR / n : null,
    exactRefVsRef: n ? exactRR / n : null,
    accuracyTarget: withExp ? rightT / withExp : null,
    accuracyRef: withExp ? rightR / withExp : null,
    logprobGap: gaps.length ? gaps.reduce((s, x) => s + x, 0) / gaps.length : null,
    nHunters,
  };
}
