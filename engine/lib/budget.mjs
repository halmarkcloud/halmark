// Daily spend guard. Every call's real cost (OpenRouter usage.cost) is added to data/spend.json;
// house runs and hunter scans stop for the day once DAILY_BUDGET_USD is reached.
import { join } from 'node:path';
import { DATA } from './config.mjs';
import { readJson, writeJson } from './store.mjs';

const FILE = () => join(DATA, 'spend.json');
const today = () => new Date().toISOString().slice(0, 10);
// no limit unless DAILY_BUDGET_USD is set (the operator chose to top up credits manually instead)
export const dailyBudget = () => (process.env.DAILY_BUDGET_USD ? Number(process.env.DAILY_BUDGET_USD) : Infinity);

export async function spentToday() {
  return (await readJson(FILE(), {}))[today()] || 0;
}
export async function addSpend(records) {
  const usd = records.reduce((s, r) => s + (Number(r.usage?.cost) || 0), 0);
  if (!usd) return 0;
  const led = await readJson(FILE(), {});
  led[today()] = (led[today()] || 0) + usd;
  await writeJson(FILE(), led);
  return usd;
}
export async function budgetLeft() {
  return Math.max(0, dailyBudget() - (await spentToday()));
}
