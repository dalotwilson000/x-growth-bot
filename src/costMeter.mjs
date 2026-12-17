// Local cost meter for the X pay-per-use API.
//
// X bills every request AND every object returned through an expansion. The
// prices below are the ones the console itself serves from
// https://console.x.com/api/credits/pricing, captured on 2026-12-16.
//
// Without this meter the account once burned $10.08 in a single day without
// anyone noticing, because the only symptom was a 402 three days later.
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOG_PATH = path.join(ROOT, 'data', 'cost-log.jsonl');

// requestTypePricing + eventTypePricing from the X developer console.
export const PRICING = {
  requestType: {
    ContentCreateWithUrl: 0.2,
    ContentCreate: 0.01,
    ContentManage: 0.005,
    MediaMetadata: 0.005,
    PostCreate: 0.015,
    Write: 0.01,
    CountsRecent: 0.005,
    CountsAll: 0.01,
    Trends: 0.01,
    Bookmark: 0.005,
    ListCreate: 0.01,
    ListManage: 0.005,
    PrivacyUpdate: 0.01,
    MuteDelete: 0.005,
    DmInteractionCreate: 0.015,
    InteractionDelete: 0.01,
    UserInteractionCreate: 0.015,
    ContentCreateSummoned: 0.01,
  },
  // Objects returned through expansions are billed at the resource rate.
  eventType: {
    Post: 0.005,
    User: 0.01,     // note: double the rate of a post
    Media: 0.005,
    ProfileUpdate: 0.005,
    Like: 0.001,
    Follow: 0.01,
    Topic: 0.005,
    News: 0.005,
    Space: 0.005,
    Poll: 0.005,
    Community: 0.005,
    DirectMessage: 0.01,
    Mute: 0.001,
    User: 0.01,
    List: 0.005,
    Place: 0.005,
    Block: 0.001,
  },
  // Anything not in the list is billed as a plain read.
  default: 0.005,
};

export function priceOf(kind, type) {
  if (kind === 'event') return PRICING.eventType[type] ?? PRICING.default;
  return PRICING.requestType[type] ?? PRICING.default;
}

// Record one billable operation.
export async function record(kind, type, count = 1, note = '') {
  try {
    await mkdir(path.dirname(LOG_PATH), { recursive: true });
    const unit = priceOf(kind, type);
    await appendFile(LOG_PATH, `${JSON.stringify({
      at: new Date().toISOString(), kind, type, count, unit, cost: unit * count, note,
    })}\n`);
  } catch {
    // never let metering break the real work
  }
}

// Batch helper: record a group of objects of one type.
export async function recordObjects(kind, type, count, note = '') {
  if (!count) return;
  await record(kind, type, count, note);
}

// Local estimate of today's spend, and of the current cycle.
export async function spendSummary() {
  let rows = [];
  try {
    rows = (await readFile(LOG_PATH, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    rows = [];
  }
  const today = new Date().toISOString().slice(0, 10);
  const todayRows = rows.filter((r) => r.at.slice(0, 10) === today);
  const byType = {};
  for (const row of todayRows) {
    const key = `${row.kind}:${row.type}`;
    byType[key] = (byType[key] || 0) + row.cost;
  }
  return {
    today,
    estimated_spend_today: Number(todayRows.reduce((s, r) => s + r.cost, 0).toFixed(4)),
    by_type: Object.fromEntries(Object.entries(byType).map(([k, v]) => [k, Number(v.toFixed(4))])),
    operations_today: todayRows.length,
  };
}
