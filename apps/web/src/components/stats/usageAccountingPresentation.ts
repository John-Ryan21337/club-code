import type { UsageStatsAccountingDayEntry } from "@cafecode/contracts";

export type UsageAccountingRole = UsageStatsAccountingDayEntry["role"];
export type UsageAccountingRange = 7 | 14 | 30;

export interface RecordedTokenCounts {
  inputTokens: bigint;
  cachedInputTokens: bigint;
  cacheWriteInputTokens: bigint;
  outputTokens: bigint;
  reasoningOutputTokens: bigint;
}

export const RECORDED_TOKEN_FIELDS = [
  { key: "inputTokens", label: "Input" },
  { key: "uncachedInputTokens", label: "Uncached input", color: "bg-muted-foreground/45" },
  { key: "cachedInputTokens", label: "Cache reads", color: "bg-emerald-500/65" },
  { key: "cacheWriteInputTokens", label: "Cache writes", color: "bg-amber-500/65" },
  { key: "outputTokens", label: "Recorded output" },
  { key: "reasoningOutputTokens", label: "Reasoning in recorded output" },
] as const;

export const TOKEN_COMPOSITION_FIELDS = [
  ...RECORDED_TOKEN_FIELDS.filter((field) => "color" in field),
  { key: "nonReasoningOutputTokens", label: "Other output", color: "bg-primary/65" },
  { key: "reasoningOutputTokens", label: "Reasoning", color: "bg-sky-500/65" },
] as const;

const integerFormat = new Intl.NumberFormat("en-US");
const shortDayFormat = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const longDayFormat = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});
const DAY_MS = 86_400_000;

export function formatRecordedTokens(value: bigint) {
  return integerFormat.format(value);
}

export function formatRecordedCounter(
  key: (typeof RECORDED_TOKEN_FIELDS)[number]["key"],
  value: bigint,
) {
  if (value === 0n && (key === "outputTokens" || key === "reasoningOutputTokens")) {
    return "None recorded";
  }
  return formatRecordedTokens(value);
}

export function formatRecordedDay(day: string, long = false) {
  const format = long ? longDayFormat : shortDayFormat;
  return format.format(new Date(`${day}T00:00:00Z`));
}

export function getRecordedTokenComposition(counts: RecordedTokenCounts) {
  return {
    ...counts,
    nonReasoningOutputTokens: counts.outputTokens - counts.reasoningOutputTokens,
    uncachedInputTokens:
      counts.inputTokens - counts.cachedInputTokens - counts.cacheWriteInputTokens,
  };
}

export function formatRecordedCacheReuse(counts: RecordedTokenCounts): string | null {
  if (counts.inputTokens === 0n) return null;
  if (counts.cachedInputTokens === 0n) return "0%";
  if (counts.cachedInputTokens === counts.inputTokens) return "100%";
  const percent = (Number(counts.cachedInputTokens) / Number(counts.inputTokens)) * 100;
  if (percent < 0.1) return "<0.1%";
  if (percent > 99.9) return ">99.9%";
  return `${percent.toFixed(1)}%`;
}

function newCounts(): RecordedTokenCounts {
  return {
    inputTokens: 0n,
    cachedInputTokens: 0n,
    cacheWriteInputTokens: 0n,
    outputTokens: 0n,
    reasoningOutputTokens: 0n,
  };
}

function addCounts(
  total: RecordedTokenCounts,
  row: Pick<UsageStatsAccountingDayEntry, keyof RecordedTokenCounts>,
) {
  total.inputTokens += BigInt(row.inputTokens);
  total.cachedInputTokens += BigInt(row.cachedInputTokens);
  total.cacheWriteInputTokens += BigInt(row.cacheWriteInputTokens);
  total.outputTokens += BigInt(row.outputTokens);
  total.reasoningOutputTokens += BigInt(row.reasoningOutputTokens);
}

function getAccountingModelKey(row: Pick<UsageStatsAccountingDayEntry, "provider" | "model">) {
  return JSON.stringify([row.provider, row.model]);
}

export function buildUsageAccountingView(
  rows: readonly UsageStatsAccountingDayEntry[],
  today: string,
  days: UsageAccountingRange,
  role: UsageAccountingRole,
) {
  // Treat each server-local day key as a calendar date. UTC arithmetic keeps
  // the date sequence independent of the renderer timezone and DST changes.
  const end = Date.parse(`${today}T00:00:00Z`);
  if (!Number.isFinite(end)) {
    return { daily: [], models: [] };
  }

  const dayKeys = Array.from({ length: days }, (_, index) =>
    new Date(end - (days - 1 - index) * DAY_MS).toISOString().slice(0, 10),
  );
  const byDay = new Map<string, RecordedTokenCounts>();
  const byModel = new Map<
    string,
    {
      key: string;
      model: string;
      provider: UsageStatsAccountingDayEntry["provider"];
      counts: RecordedTokenCounts;
      rows: UsageStatsAccountingDayEntry[];
    }
  >();

  for (const row of rows) {
    if (row.role !== role || row.day < dayKeys[0]! || row.day > today) continue;
    let day = byDay.get(row.day);
    if (!day) {
      day = newCounts();
      byDay.set(row.day, day);
    }
    addCounts(day, row);

    const key = getAccountingModelKey(row);
    let model = byModel.get(key);
    if (!model) {
      model = { key, model: row.model, provider: row.provider, counts: newCounts(), rows: [] };
      byModel.set(key, model);
    }
    addCounts(model.counts, row);
    model.rows.push(row);
  }

  return {
    daily: dayKeys.map((day) => ({ day, counts: byDay.get(day) ?? null })),
    models: [...byModel.values()].toSorted(
      (left, right) =>
        Number(
          right.counts.inputTokens +
            right.counts.outputTokens -
            left.counts.inputTokens -
            left.counts.outputTokens,
        ) ||
        left.provider.localeCompare(right.provider) ||
        left.model.localeCompare(right.model),
    ),
  };
}

export type RecordedAccountingDay = ReturnType<typeof buildUsageAccountingView>["daily"][number];
export type RecordedAccountingModel = ReturnType<typeof buildUsageAccountingView>["models"][number];
