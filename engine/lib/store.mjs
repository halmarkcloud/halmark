// File layout
//   data/epochs/current.json              open epoch (seed, hash, revealAfter)   private
//   data/epochs/<id>/probes.json          the probe set                          private until reveal
//   data/epochs/<id>/targets.json         endpoint snapshot at opening           private
//   data/epochs/<id>/raw.jsonl            every call, append-only                private until reveal
//   data/public/epochs/<id>/...           published after the epoch: probes, raw, results, trees, claims
//   data/status.json                      what the web status board reads
import { mkdir, readFile, writeFile, appendFile, copyFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DATA } from './config.mjs';

export const P = {
  epochs: () => join(DATA, 'epochs'),
  current: () => join(DATA, 'epochs', 'current.json'),
  epoch: id => join(DATA, 'epochs', String(id)),
  probes: id => join(DATA, 'epochs', String(id), 'probes.json'),
  targets: id => join(DATA, 'epochs', String(id), 'targets.json'),
  raw: id => join(DATA, 'epochs', String(id), 'raw.jsonl'),
  pub: id => join(DATA, 'public', 'epochs', String(id)),
  status: () => join(DATA, 'status.json'),
  scans: () => join(DATA, 'scans.json'),
};

export async function readJson(f, fallback = null) {
  try { return JSON.parse(await readFile(f, 'utf8')); } catch { return fallback; }
}
export async function writeJson(f, v) {
  await mkdir(join(f, '..'), { recursive: true });
  await writeFile(f, JSON.stringify(v, null, 2));
}
export async function appendRaw(id, records) {
  await mkdir(P.epoch(id), { recursive: true });
  await appendFile(P.raw(id), records.map(r => JSON.stringify(r)).join('\n') + '\n');
}
export async function readRaw(id) {
  if (!existsSync(P.raw(id))) return [];
  return (await readFile(P.raw(id), 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l));
}
export async function publish(id, files) {
  await mkdir(P.pub(id), { recursive: true });
  for (const [src, name] of files) if (existsSync(src)) await copyFile(src, join(P.pub(id), name));
}
