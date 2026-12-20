// On-chain side. Reads ABIs from chain/artifacts. The aggregator key is read from
// AGGREGATOR_KEY in halmark/.env (created by the user; never printed).
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { JsonRpcProvider, Wallet, Contract, id as hashId } from 'ethers';
import { ROOT, chainConfig } from './config.mjs';

function abi(name) {
  const f = join(ROOT, 'chain', 'artifacts', 'contracts', `${name}.sol`, `${name}.json`);
  if (!existsSync(f)) throw new Error(`missing ABI ${name}: run "npm run build" in chain/`);
  return JSON.parse(readFileSync(f, 'utf8')).abi;
}

export const modelKey = modelId => hashId(modelId); // bytes32 modelId used on-chain

// The Robinhood Chain RPC sometimes drops the TLS handshake or serves a stale certificate chain from
// one edge; a retry lands on a healthy one. Re-sending the same signed tx is harmless.
class RetryProvider extends JsonRpcProvider {
  async _send(payload) {
    for (let i = 0; ; i++) {
      try { return await super._send(payload); }
      catch (e) { if (i >= 6) throw e; await new Promise(r => setTimeout(r, 1500 * (i + 1))); }
    }
  }
}

let signerOverride = null;
/** Test suite only: use an unlocked local-node signer instead of AGGREGATOR_KEY. */
export function useSigner(s) { signerOverride = s; }

export function connect({ write = false } = {}) {
  const cfg = chainConfig();
  if (!cfg.deployed) return null;
  const provider = signerOverride?.provider || new RetryProvider(cfg.rpc, cfg.chainId, { staticNetwork: true, batchMaxCount: 1 });
  let runner = provider;
  if (write && signerOverride) runner = signerOverride;
  else if (write) {
    if (!process.env.AGGREGATOR_KEY) throw new Error('AGGREGATOR_KEY missing in .env');
    runner = new Wallet(process.env.AGGREGATOR_KEY, provider);
  }
  return {
    cfg, provider, runner,
    registry: new Contract(cfg.providerRegistry, abi('ProviderRegistry'), runner),
    book: new Contract(cfg.epochBook, abi('EpochBook'), runner),
    verdicts: new Contract(cfg.verdicts, abi('Verdicts'), runner),
  };
}

/** Providers declare their payout/stake address for an endpoint in data/providers.json:
 *  { "<model id>": { "<openrouter tag>": "0xProviderAddress" } } — empty until someone registers. */
export function providerAddress(map, modelId, tag) {
  return map?.[modelId]?.[tag] || null;
}

/** Unregistered endpoints are posted under a deterministic placeholder address derived from the tag,
 *  so the history is auditable without anyone owning that address. */
export function independentAddress(tag) {
  return '0x' + hashId(`halmark:independent:${tag}`).slice(26);
}

/**
 * Registered endpoints straight from ProviderRegistry `Registered` events:
 * { "<model id>": { "<endpointInfo / openrouter tag>": "0xProvider" } }.
 * Providers put their OpenRouter endpoint tag (e.g. "deepinfra/fp8") in endpointInfo.
 */
export async function registryMap(c, modelIds) {
  const byHash = new Map(modelIds.map(m => [modelKey(m).toLowerCase(), m]));
  const out = {};
  const from = Number(c.cfg.deployBlock || 0);
  const latest = await c.provider.getBlockNumber();
  const step = 50_000;
  for (let b = from; b <= latest; b += step) {
    const logs = await c.registry.queryFilter(c.registry.filters.Registered(), b, Math.min(latest, b + step - 1));
    for (const l of logs) {
      const model = byHash.get(String(l.args.modelId).toLowerCase());
      if (!model) continue;
      if (!(await c.registry.isRegistered(l.args.provider, l.args.modelId))) continue; // exited since
      (out[model] ||= {})[String(l.args.endpointInfo).trim()] = l.args.provider;
    }
  }
  return out;
}
