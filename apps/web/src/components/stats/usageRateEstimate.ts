import type { UsageStatsAccountingDayEntry } from "@cafecode/contracts";

export const USAGE_RATE_FIELDS = [
  { key: "input", label: "Uncached input" },
  { key: "cacheRead", label: "Cache reads" },
  { key: "cacheWrite", label: "Cache writes" },
  { key: "output", label: "Output" },
] as const;

export type UsageRateKey = (typeof USAGE_RATE_FIELDS)[number]["key"];
export type UsageRateInputs = Record<UsageRateKey, string>;

// Rates use whole microdollars per million tokens. Multiplying by a token
// count keeps exact results in trillionths of a dollar until display.
const MICROS_PER_DOLLAR = 1_000_000n;
const UNITS_PER_DOLLAR = MICROS_PER_DOLLAR ** 2n;
const MAX_RATE = MICROS_PER_DOLLAR ** 2n;

export function parseUsageRate(value: string): bigint | null {
  const decimal = value.trim();
  if (!/^\d{1,7}(?:\.\d{1,6})?$/.test(decimal)) return null;
  const [integer, fraction = ""] = decimal.split(".");
  const micros = BigInt(integer!) * MICROS_PER_DOLLAR + BigInt(fraction.padEnd(6, "0"));
  return micros <= MAX_RATE ? micros : null;
}

export function parseUsageRates(input: UsageRateInputs) {
  const inputRate = parseUsageRate(input.input);
  const cacheRead = parseUsageRate(input.cacheRead);
  const cacheWrite = parseUsageRate(input.cacheWrite);
  const output = parseUsageRate(input.output);
  if (inputRate === null || cacheRead === null || cacheWrite === null || output === null)
    return null;
  return { input: inputRate, cacheRead, cacheWrite, output };
}

export function estimateRecordedUsage(
  rows: readonly UsageStatsAccountingDayEntry[],
  rates: NonNullable<ReturnType<typeof parseUsageRates>>,
) {
  let apiEquivalent = 0n;
  let netCacheSavings = 0n;
  let pricedRows = 0;
  let pricedInputTokens = 0n;
  let pricedOutputTokens = 0n;
  let daysWithoutRecordedOutput = 0;

  for (const row of rows) {
    // An output-only row does not establish an input denominator. Skip it
    // instead of giving unmeasured input a dollar value of zero.
    if (row.model === "unknown" || row.inputTokens === 0) continue;
    const input = BigInt(row.inputTokens);
    const reads = BigInt(row.cachedInputTokens);
    const writes = BigInt(row.cacheWriteInputTokens);
    const output = BigInt(row.outputTokens);
    const inputCost =
      (input - reads - writes) * rates.input + reads * rates.cacheRead + writes * rates.cacheWrite;
    apiEquivalent += inputCost + output * rates.output;
    netCacheSavings += input * rates.input - inputCost;
    pricedRows++;
    pricedInputTokens += input;
    pricedOutputTokens += output;
    if (output === 0n) daysWithoutRecordedOutput++;
  }

  return {
    apiEquivalent,
    netCacheSavings,
    pricedRows,
    excludedRows: rows.length - pricedRows,
    pricedInputTokens,
    pricedOutputTokens,
    daysWithoutRecordedOutput,
  };
}

const wholeDollars = new Intl.NumberFormat("en-US");

export function formatUsageEstimate(amount: bigint, rounding: "nearest" | "truncate" = "nearest") {
  const sign = amount < 0n ? "−" : "";
  const magnitude = amount < 0n ? -amount : amount;
  // Preserve a nonzero amount below one microdollar in the readout.
  if (magnitude > 0n && magnitude < MICROS_PER_DOLLAR) return `${sign}<$0.000001`;
  const rounded = magnitude + (rounding === "nearest" ? MICROS_PER_DOLLAR / 2n : 0n);
  const integer = wholeDollars.format(rounded / UNITS_PER_DOLLAR);
  const fraction = ((rounded % UNITS_PER_DOLLAR) / MICROS_PER_DOLLAR)
    .toString()
    .padStart(6, "0")
    .replace(/0+$/, "")
    .padEnd(2, "0");
  return `${sign}$${integer}.${fraction}`;
}
