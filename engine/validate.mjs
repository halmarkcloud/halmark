// Detector validation, required before any public claim.
//  negative control: reference vs reference (same endpoint as target) → should be "match" (false-positive check)
//  positive control: a clearly different model answering as the target → should be detected
// Writes data/validation.json. Uses real API calls (costs a little).
import { join } from 'node:path';
import { MODELS, DATA } from './lib/config.mjs';
import { probeSet } from './lib/probes.mjs';
import { viaOpenRouter } from './lib/llm.mjs';
import { evaluate } from './lib/stats.mjs';
import { writeJson } from './lib/store.mjs';

const DIFFERENT = { id: 'meta-llama/llama-3.1-8b-instruct', note: 'a much smaller, different model' };

async function run(model, refTag, targetModel, targetTag, probes) {
  const rows = [];
  for (const p of probes) {
    const [t, r1, r2] = await Promise.all([
      viaOpenRouter(targetModel, targetTag, p.prompt, {}),
      viaOpenRouter(model, refTag, p.prompt, {}),
      viaOpenRouter(model, refTag, p.prompt, {}),
    ]);
    rows.push({ probeId: p.id, expected: p.expected, target: t.ok ? { text: t.text, hunter: 'validation' } : null, ref1: r1.ok ? { text: r1.text } : null, ref2: r2.ok ? { text: r2.text } : null });
  }
  return evaluate(rows, { seed: `validate:${targetModel}:${targetTag}` });
}

export async function validate(n = 40, only = null) {
  if (!process.env.OPENROUTER_API_KEY) throw new Error('OPENROUTER_API_KEY missing');
  const { set } = probeSet(`validation-${Date.now()}`, n);
  const out = [];
  const prev = await (await import('./lib/store.mjs')).readJson(join(DATA, 'validation.json'), { results: [] });
  for (const m of MODELS.filter(m => m.reference.via === 'openrouter' && (!only || m.id === only || m.label === only))) {
    const ref = m.reference.tag;
    const neg = await run(m.id, ref, m.id, ref, set.probes);
    const pos = await run(m.id, ref, DIFFERENT.id, undefined, set.probes).catch(e => ({ error: e.message }));
    out.push({ model: m.label, negative: { expect: 'match', got: neg.status, p: neg.p, n: neg.n }, positive: { expect: 'detect', against: DIFFERENT.id, got: pos.status, p: pos.p, n: pos.n } });
    console.log(`${m.label}: ref-vs-ref → ${neg.status} (p=${neg.p.toFixed(4)}), vs ${DIFFERENT.id} → ${pos.status} (p=${pos.p?.toFixed?.(4)})`);
  }
  // keep earlier results for models not re-run this time
  const merged = [...(prev.results || []).filter(r => !out.some(o => o.model === r.model)), ...out];
  await writeJson(join(DATA, 'validation.json'), { at: new Date().toISOString(), n, note: 'positive control uses a different small model; a same-model quantized pair run in-house is the stronger test', results: merged });
}
