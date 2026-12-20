// OpenAI-compatible chat calls: OpenRouter (provider pinned, no fallback) or a maker's direct API.
import { OPENROUTER, PARAMS } from './config.mjs';

const UA = 'halmark-engine/1';

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** POST with retries on rate limits, 5xx and network errors (2s, 6s, 15s backoff). */
async function post(url, key, body, timeoutMs = 120_000) {
  // rate limits (429) get longer waits than network errors: new OpenRouter accounts have low per-minute caps
  const waits = { net: [2000, 6000, 15000], rate: [5000, 15000, 30000, 60000] };
  let r;
  for (let i = 0; ; i++) {
    r = await postOnce(url, key, body, timeoutMs);
    const kind = r.status === 429 ? 'rate' : (r.status === 0 || r.status >= 500) ? 'net' : null;
    if (!kind || i >= waits[kind].length) return r;
    await sleep(waits[kind][i]);
  }
}

async function postOnce(url, key, body, timeoutMs) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'user-agent': UA, 'x-title': 'Halmark' },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
    const latencyMs = Date.now() - t0;
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* keep raw */ }
    return { ok: res.ok, status: res.status, latencyMs, json, raw: json ? null : text.slice(0, 500) };
  } catch (e) {
    return { ok: false, status: 0, latencyMs: Date.now() - t0, json: null, raw: String(e.message || e) };
  } finally { clearTimeout(t); }
}

function baseBody(model, prompt, { logprobs, seed, openrouter }) {
  const b = {
    model,
    messages: [{ role: 'user', content: prompt }],
    temperature: 0, top_p: 1, max_tokens: PARAMS.maxTokens,
  };
  if (seed) b.seed = 7;
  if (logprobs) { b.logprobs = true; b.top_logprobs = 0; }
  // Reasoning models (e.g. Kimi K3) think before answering. Same setting on both sides:
  // low effort, reasoning kept out of the answer text we compare.
  if (openrouter) b.reasoning = { effort: 'low', exclude: true };
  return b;
}

const stripThink = s => (s == null ? s : String(s).replace(/<think>[\s\S]*?<\/think>/g, '').trim());

export function parse(r) {
  const c = r.json?.choices?.[0];
  const text = stripThink(c?.message?.content ?? null);
  const finish = c?.finish_reason ?? null;
  // an empty answer is not an answer (usually the token budget went to reasoning)
  const empty = r.ok && !!c && (text == null || text === '');
  return {
    ok: r.ok && !!c && !empty,
    httpStatus: r.status,
    latencyMs: r.latencyMs,
    text: empty ? null : text,
    finish,
    logprobs: c?.logprobs?.content?.slice(0, 16).map(t => ({ t: t.token, lp: t.logprob })) ?? null,
    servedBy: r.json?.provider ?? null,   // OpenRouter reports the provider that served it
    genId: r.json?.id ?? null,
    servedModel: r.json?.model ?? null,   // what the provider says it ran; never overwrites the model under test
    usage: r.json?.usage ? { in: r.json.usage.prompt_tokens, out: r.json.usage.completion_tokens, cost: r.json.usage.cost ?? null } : null,
    error: empty ? `empty answer (finish: ${finish})` : r.ok ? null : (r.json?.error?.message || r.raw || `HTTP ${r.status}`),
  };
}

/** One call to `modelId` pinned to OpenRouter endpoint `tag`. */
export async function viaOpenRouter(modelId, tag, prompt, caps = {}) {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) return { ok: false, error: 'OPENROUTER_API_KEY missing' };
  const body = baseBody(modelId, prompt, { ...caps, openrouter: true });
  if (tag) body.provider = { only: [tag], allow_fallbacks: false }; // no tag = OpenRouter auto-routing
  body.usage = { include: true };          // OpenRouter returns the real cost per call
  let r = await post(`${OPENROUTER}/chat/completions`, key, body);
  if (!r.ok && caps.logprobs && r.status === 400) { // endpoint refused logprobs: retry plain
    delete body.logprobs; delete body.top_logprobs;
    r = await post(`${OPENROUTER}/chat/completions`, key, body);
  }
  return parse(r);
}

/** One call to the model maker's own API. */
export async function viaDirect(ref, prompt) {
  const key = process.env[ref.keyEnv];
  if (!key) return { ok: false, error: `${ref.keyEnv} missing` };
  return parse(await post(`${ref.baseUrl.replace(/\/$/, '')}/chat/completions`, key, baseBody(ref.model, prompt, {})));
}

/** Live list of OpenRouter endpoints (public, no key needed). */
export async function listEndpoints(modelId) {
  const res = await fetch(`${OPENROUTER}/models/${modelId}/endpoints`, { headers: { 'user-agent': UA } });
  if (!res.ok) throw new Error(`endpoints ${modelId}: HTTP ${res.status}`);
  const d = (await res.json()).data;
  return d.endpoints.map(e => ({
    tag: e.tag,
    provider: e.provider_name,
    quantization: e.quantization || 'unknown',
    logprobs: (e.supported_parameters || []).includes('logprobs'),
    seed: (e.supported_parameters || []).includes('seed'),
    status: e.status,
  }));
}
