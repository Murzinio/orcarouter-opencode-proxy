/** Request counting for the OrcaRouter proxy.
 *
 * Every counted request is recorded in `<dataDir>/counts.json`, keyed by UTC
 * date (`%Y-%m-%d`, matching OrcaRouter's 00:00 UTC buckets). `GET /stats`
 * serves today's counters plus lifetime totals; AI Meter reads `free_used`.
 *
 * Free classification is a name heuristic: a model counts as free when its id
 * ends with `-free` or equals `orcarouter/free`. OrcaRouter's own docs warn to
 * check the `pricing` block rather than the name — but also state the `-free`
 * suffix *is* the mark — so this rule is right for the models OrcaRouter
 * publishes today and wrong the day they change the convention. If a paid
 * model ever ships with a `-free` suffix (or vice versa), update this function
 * and its tests; anything the rule cannot classify as free counts as paid.
 */

import fs from "node:fs";
import path from "node:path";

export const COUNTS_FILE = "counts.json";

/**
 * Distinct model ids kept per by_model map (per day and lifetime). Model ids
 * come from clients, so the map must stay bounded; ids past the cap are
 * tallied under OTHER_MODELS_KEY. Free/paid totals stay exact either way.
 */
export const MAX_MODELS_PER_MAP = 500;
export const OTHER_MODELS_KEY = "(other)";

export interface DayCounts {
  free_used: number;
  free_rejected: number;
  paid_used: number;
  paid_rejected: number;
  by_model: Record<string, number>;
}

export interface CountsStore {
  days: Record<string, DayCounts>;
  lifetime: DayCounts;
}

export interface Stats {
  day: string;
  free_used: number;
  free_rejected: number;
  paid_used: number;
  paid_rejected: number;
  by_model: Record<string, number>;
  lifetime: DayCounts;
}

export function isFreeModel(model: string): boolean {
  return model === "orcarouter/free" || model.endsWith("-free");
}

/** `status` buckets: 2xx = used, 429 = hit the cap, anything else uncounted. */
export function classifyStatus(status: number): "used" | "rejected" | "ignore" {
  if (status >= 200 && status <= 299) return "used";
  if (status === 429) return "rejected";
  return "ignore";
}

export function utcDay(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function emptyCounts(): DayCounts {
  // Null-prototype maps: a model id like "toString" or "__proto__" must count
  // as data, never resolve to Object.prototype (or mutate it, via __proto__).
  return { free_used: 0, free_rejected: 0, paid_used: 0, paid_rejected: 0, by_model: Object.create(null) };
}

function emptyStore(): CountsStore {
  return { days: Object.create(null), lifetime: emptyCounts() };
}

function asDayCounts(value: unknown): DayCounts {
  const base = emptyCounts();
  if (value === null || typeof value !== "object") return base;
  const obj = value as Record<string, unknown>;
  for (const key of ["free_used", "free_rejected", "paid_used", "paid_rejected"] as const) {
    const n = obj[key];
    if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) base[key] = n;
  }
  const byModel = obj["by_model"];
  if (byModel !== null && typeof byModel === "object" && !Array.isArray(byModel)) {
    for (const [model, n] of Object.entries(byModel as Record<string, unknown>)) {
      if (typeof n === "number" && Number.isSafeInteger(n) && n > 0) base.by_model[model] = n;
    }
  }
  return base;
}

export function loadStore(dataDir: string): CountsStore {
  const filePath = path.join(dataDir, COUNTS_FILE);
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") return emptyStore();
    throw err;
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    // A corrupt counts file must not take the proxy (or /stats) down: start
    // fresh in memory and overwrite it on the next recorded request.
    console.error(`orcarouter-proxy: ${COUNTS_FILE} is not valid JSON, starting fresh`);
    return emptyStore();
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) return emptyStore();
  const obj = data as Record<string, unknown>;
  const store = emptyStore();
  const days = obj["days"];
  if (days !== null && typeof days === "object" && !Array.isArray(days)) {
    for (const [day, counts] of Object.entries(days as Record<string, unknown>)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(day)) store.days[day] = asDayCounts(counts);
    }
  }
  store.lifetime = asDayCounts(obj["lifetime"]);
  return store;
}

export function saveStore(dataDir: string, store: CountsStore): void {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const filePath = path.join(dataDir, COUNTS_FILE);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2));
  fs.renameSync(tmpPath, filePath);
}

function bump(counts: DayCounts, model: string, outcome: "used" | "rejected"): void {
  const free = isFreeModel(model);
  if (outcome === "used") {
    if (free) counts.free_used += 1;
    else counts.paid_used += 1;
  } else {
    if (free) counts.free_rejected += 1;
    else counts.paid_rejected += 1;
  }
  const known = counts.by_model[model] !== undefined;
  const key = known || Object.keys(counts.by_model).length < MAX_MODELS_PER_MAP ? model : OTHER_MODELS_KEY;
  counts.by_model[key] = (counts.by_model[key] ?? 0) + 1;
}

/** Record one counted request (2xx or 429). Throws on I/O errors. */
export function recordRequest(dataDir: string, model: string, status: number, now: Date = new Date()): void {
  const outcome = classifyStatus(status);
  if (outcome === "ignore") return;
  const store = loadStore(dataDir);
  const day = utcDay(now);
  const dayCounts = store.days[day] ?? emptyCounts();
  bump(dayCounts, model, outcome);
  store.days[day] = dayCounts;
  bump(store.lifetime, model, outcome);
  saveStore(dataDir, store);
}

export function buildStats(dataDir: string, now: Date = new Date()): Stats {
  const store = loadStore(dataDir);
  const day = utcDay(now);
  const today = store.days[day] ?? emptyCounts();
  return {
    day,
    free_used: today.free_used,
    free_rejected: today.free_rejected,
    paid_used: today.paid_used,
    paid_rejected: today.paid_rejected,
    by_model: { ...today.by_model },
    lifetime: {
      free_used: store.lifetime.free_used,
      free_rejected: store.lifetime.free_rejected,
      paid_used: store.lifetime.paid_used,
      paid_rejected: store.lifetime.paid_rejected,
      by_model: { ...store.lifetime.by_model },
    },
  };
}
