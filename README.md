# Halmark

Proof that the AI model behind an API is the one you pay for.

Third-party providers resell open models (Kimi K3, MiniMax M3 and others). Some quietly serve a smaller or more compressed version. Halmark sends the same prompts to each provider and to the model maker's own API, compares the answers with open statistics, and publishes the result.

Site: [halmark.cloud](https://halmark.cloud) · X: [@halmarkcloud](https://x.com/halmarkcloud)

## How it works

1. **Seal the probes.** Each epoch (7 days) draws 300 prompts from a secret seed. The hash of the probe set is published before any test runs.
2. **Ask both.** Every prompt goes to the provider and, at the same moment, twice to the official API. Temperature 0, provider pinned, no fallbacks.
3. **Compare.** A sign-flip permutation test plus an embedding distance test, Bonferroni-corrected. A provider is marked "does not match" only at p < 0.001 over 200+ probes from 3+ independent hunters.
4. **Slash.** Registered providers stake USDG. After a 24-hour dispute window, 20% of a flagged stake is slashed; half goes to the hunters of that epoch.

When an epoch ends, the probe set, every raw answer and the results are published, so anyone can recompute them.

## Run a Scan

Anyone can help check providers. Connect a wallet on [halmark.cloud](https://halmark.cloud), sign a message (free, no transaction) and the server runs five probes on the least-checked endpoint. Valid probes count toward that epoch's hunter rewards.

## Layout

| Path | What |
| --- | --- |
| `server.mjs` | Web server: status board, scans, public data, admin |
| `engine/` | Probes, runner, statistics, epochs, keeper, CLI |
| `chain/contracts/` | `EpochBook`, `ProviderRegistry`, `Verdicts` (Solidity 0.8.24, OpenZeppelin 5) |
| `public/` | Site |

## Run it locally

Node 22+.

```sh
npm install
npm test                      # engine tests
npm run doctor                # checks keys and lists the endpoints it can test
npm start                     # http://localhost:5995
npm run keeper                # opens epochs, runs house probes, closes them
```

Put your OpenRouter key in `.env` (see `.env.example`) or paste it in `/admin` after signing in with the wallet set in `ADMIN_ADDRESS`.

Contract tests: `cd chain && npm install && npx hardhat test`.
