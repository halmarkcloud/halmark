// Runs probes against a target endpoint and the model maker's reference (twice),
// all three calls for a probe fired together so they share the same time window.
import { randomUUID } from 'node:crypto';
import { MODELS } from './config.mjs';
import { viaOpenRouter, viaDirect } from './llm.mjs';
import { appendRaw } from './store.mjs';
import { addSpend } from './budget.mjs';

export function modelById(id) {
  const m = MODELS.find(x => x.id === id);
  if (!m) throw new Error(`unknown model ${id}`);
  return m;
}

function callRef(model, prompt) {
  const ref = model.reference;
  return ref.via === 'openrouter' ? viaOpenRouter(model.id, ref.tag, prompt, {}) : viaDirect(ref, prompt);
}

async function pool(items, size, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

/**
 * @param target {tag, provider, quantization, logprobs, seed}
 * @returns records appended to raw.jsonl
 */
export async function runBatch({ epochId, modelId, target, probes, hunter = 'house', concurrency = 3, persist = true }) {
  const model = modelById(modelId);
  const runId = randomUUID();
  const refTag = model.reference.via === 'openrouter' ? model.reference.tag : `direct:${model.reference.baseUrl}`;
  const records = [];
  await pool(probes, concurrency, async probe => {
    const ts = new Date().toISOString();
    const [t, r1, r2] = await Promise.all([
      viaOpenRouter(model.id, target.tag, probe.prompt, { logprobs: target.logprobs, seed: target.seed }),
      callRef(model, probe.prompt),
      callRef(model, probe.prompt),
    ]);
    const base = { epoch: epochId, runId, model: model.id, target: target.tag, probeId: probe.id, hunter, ts };
    records.push(
      { ...base, role: 'target', endpoint: target.tag, ...t },
      { ...base, role: 'ref1', endpoint: refTag, ...r1 },
      { ...base, role: 'ref2', endpoint: refTag, ...r2 },
    );
  });
  if (persist) await appendRaw(epochId, records);
  await addSpend(records);
  return records;
}

/** Group raw records into evaluation rows per (model, target). */
export function rowsFor(records, modelId, targetTag, probesById) {
  const runs = new Map();
  for (const r of records) {
    if (r.model !== modelId || r.target !== targetTag) continue;
    const k = `${r.runId}:${r.probeId}`;
    if (!runs.has(k)) runs.set(k, { probeId: r.probeId, expected: probesById.get(r.probeId)?.expected ?? null });
    const row = runs.get(k);
    row[r.role] = r.ok ? { text: r.text, logprobs: r.logprobs, hunter: r.hunter } : null;
  }
  return [...runs.values()];
}
