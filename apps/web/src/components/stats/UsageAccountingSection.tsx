import { memo, useId, useMemo, useState } from "react";
import type { UsageStatsGetResult } from "@cafecode/contracts";

import { cn } from "../../lib/utils";
import {
  formatUsageModelLabel,
  formatUsageProviderLabel,
} from "../settings/usageStatsPresentation";
import { SettingsSection } from "../settings/settingsLayout";
import {
  buildUsageAccountingView,
  formatRecordedCacheReuse,
  formatRecordedCounter,
  formatRecordedDay,
  formatRecordedTokens,
  getRecordedTokenComposition,
  RECORDED_TOKEN_FIELDS,
  TOKEN_COMPOSITION_FIELDS,
  type RecordedAccountingDay,
  type RecordedAccountingModel,
  type UsageAccountingRange,
  type UsageAccountingRole,
} from "./usageAccountingPresentation";
import { UsageRateCalculator } from "./UsageRateCalculator";

const selectClassName =
  "min-w-0 max-w-full rounded-lg border border-input bg-background px-2 py-1.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring";

const ranges = [7, 14, 30] as const;

function DailyUsageCharts({
  days,
  selectedDay,
  onSelectDay,
}: {
  days: readonly RecordedAccountingDay[];
  selectedDay: RecordedAccountingDay;
  onSelectDay: (day: string) => void;
}) {
  const dayLabel = useId();
  const peak = days.reduce((current, { counts }) => {
    const total = counts ? counts.inputTokens + counts.outputTokens : 0n;
    return total > current ? total : current;
  }, 0n);
  const scale = Number(peak || 1n);
  const detail = selectedDay.counts && getRecordedTokenComposition(selectedDay.counts);
  const reuse = detail && formatRecordedCacheReuse(detail);
  const firstDay = days[0]?.day ?? selectedDay.day;
  const lastDay = days.at(-1)?.day ?? selectedDay.day;

  return (
    <div className="space-y-4 border-b border-border/60 px-4 py-4 sm:px-5">
      <div className="grid gap-4 sm:grid-cols-2">
        <figure className="min-w-0 space-y-2">
          <figcaption className="flex justify-between gap-2 text-xs font-medium text-foreground">
            Recorded daily tokens
            <span className="text-[11px] font-normal tabular-nums text-muted-foreground">
              Peak {formatRecordedTokens(peak)}
            </span>
          </figcaption>
          <div
            aria-hidden
            className="flex h-24 items-end gap-px overflow-hidden rounded-lg border border-border/60 bg-muted/25 px-1 sm:gap-0.5"
          >
            {days.map(({ day, counts }) => {
              const composition = counts && getRecordedTokenComposition(counts);
              const total = counts ? counts.inputTokens + counts.outputTokens : 0n;
              return (
                <div
                  key={day}
                  title={`${formatRecordedDay(day)} · ${counts ? `${formatRecordedTokens(total)} tokens` : "No detail recorded"}`}
                  className={cn(
                    "flex h-full min-w-0 flex-1 flex-col-reverse overflow-hidden",
                    day === selectedDay.day && "bg-foreground/10",
                  )}
                >
                  {composition &&
                    TOKEN_COMPOSITION_FIELDS.map(({ color, key }) => (
                      <div
                        key={key}
                        className={cn("shrink-0", color)}
                        style={{ height: `${(Number(composition[key]) / scale) * 100}%` }}
                      />
                    ))}
                </div>
              );
            })}
          </div>
          <div aria-hidden className="flex justify-between text-[11px] text-muted-foreground">
            <span>{formatRecordedDay(firstDay)}</span>
            <span>{formatRecordedDay(lastDay)}</span>
          </div>
          <ul
            aria-hidden
            className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground"
          >
            {TOKEN_COMPOSITION_FIELDS.map(({ key, label, color }) => (
              <li key={key} className="flex items-center gap-1.5">
                <span className={cn("size-2 rounded-sm", color)} />
                {label}
              </li>
            ))}
          </ul>
        </figure>
        <figure className="min-w-0 space-y-2">
          <figcaption className="flex justify-between gap-2 text-xs font-medium text-foreground">
            Daily cache reuse
            <span className="text-[11px] font-normal tabular-nums text-muted-foreground">
              0–100%
            </span>
          </figcaption>
          <div
            aria-hidden
            className="flex h-24 items-end gap-px overflow-hidden rounded-lg border border-border/60 bg-muted/25 px-1 sm:gap-0.5"
          >
            {days.map(({ day, counts }) => {
              const reuseLabel = counts && formatRecordedCacheReuse(counts);
              return (
                <div
                  key={day}
                  title={`${formatRecordedDay(day)} · ${reuseLabel ?? "No input recorded"}`}
                  className={cn(
                    "flex h-full min-w-0 flex-1 flex-col-reverse overflow-hidden",
                    day === selectedDay.day && "bg-foreground/10",
                  )}
                >
                  {counts && counts.inputTokens > 0n && (
                    <div
                      className="min-h-px bg-emerald-500/65"
                      style={{
                        height: `${(Number(counts.cachedInputTokens) / Number(counts.inputTokens)) * 100}%`,
                      }}
                    />
                  )}
                </div>
              );
            })}
          </div>
          <div aria-hidden className="flex justify-between text-[11px] text-muted-foreground">
            <span>{formatRecordedDay(firstDay)}</span>
            <span>{formatRecordedDay(lastDay)}</span>
          </div>
          <p className="text-[11px] text-muted-foreground">
            Cache reads as a share of recorded input.
          </p>
        </figure>
      </div>

      <div className="space-y-3 rounded-lg border border-border/60 bg-muted/20 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex min-w-0 items-center gap-2 text-xs font-medium text-foreground">
            <span id={dayLabel}>Day</span>
            <select
              className={selectClassName}
              aria-labelledby={dayLabel}
              value={selectedDay.day}
              onChange={(event) => onSelectDay(event.target.value)}
            >
              {days.toReversed().map(({ day, counts }) => (
                <option key={day} value={day}>
                  {formatRecordedDay(day, true)}
                  {counts ? "" : " · No detail recorded"}
                </option>
              ))}
            </select>
          </label>
          {detail && (
            <span className="text-xs tabular-nums text-muted-foreground">
              {reuse === null ? "Cache reuse unavailable" : `${reuse} cache reuse`}
            </span>
          )}
        </div>
        {detail ? (
          <dl className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-3">
            {RECORDED_TOKEN_FIELDS.map(({ key, label }) => (
              <div key={key}>
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="mt-0.5 font-medium tabular-nums">
                  {formatRecordedCounter(key, detail[key])}
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="text-xs text-muted-foreground">No detailed usage recorded for this day.</p>
        )}
      </div>
    </div>
  );
}

function RecordedModelsTable({ models }: { models: readonly RecordedAccountingModel[] }) {
  const tableLabel = useId();
  return (
    <div className="space-y-2 px-4 py-4 sm:px-5">
      <h3 id={tableLabel} className="text-xs font-medium text-foreground">
        Recorded usage by model
      </h3>
      <div
        aria-labelledby={tableLabel}
        className="overflow-x-auto rounded-lg border border-border/60 outline-none focus-visible:ring-2 focus-visible:ring-ring"
        role="region"
        tabIndex={0}
      >
        <table aria-labelledby={tableLabel} className="w-full text-[11px]">
          <thead className="border-b border-border/60 bg-muted/30 text-muted-foreground">
            <tr>
              <th scope="col" className="p-2 text-left font-medium">
                Provider and model
              </th>
              {RECORDED_TOKEN_FIELDS.map(({ key, label }) => (
                <th key={key} scope="col" className="px-2 py-1.5 text-right font-medium">
                  {label}
                </th>
              ))}
              <th scope="col" className="px-2 py-1.5 text-right font-medium">
                Cache reuse
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/45">
            {models.map(({ key, model, provider, counts }) => {
              const composition = getRecordedTokenComposition(counts);
              const reuse = formatRecordedCacheReuse(counts);
              return (
                <tr key={key}>
                  <th scope="row" className="p-2 text-left font-medium">
                    <div className="text-muted-foreground">
                      {formatUsageProviderLabel(provider)}
                    </div>
                    <div
                      className="max-w-44 truncate font-mono"
                      title={formatUsageModelLabel(model)}
                    >
                      {formatUsageModelLabel(model)}
                    </div>
                  </th>
                  {RECORDED_TOKEN_FIELDS.map(({ key }) => (
                    <td key={key} className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums">
                      {formatRecordedCounter(key, composition[key])}
                    </td>
                  ))}
                  <td className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums">
                    {reuse ?? (
                      <span title="No input recorded">
                        —<span className="sr-only">No input recorded</span>
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export const UsageAccountingSection = memo(function UsageAccountingSection({
  usage,
}: {
  usage: UsageStatsGetResult;
}) {
  const roleLabel = useId();
  const rangeLabel = useId();
  const [range, setRange] = useState<UsageAccountingRange>(30);
  const [role, setRole] = useState<UsageAccountingRole>("primary");
  const [day, setDay] = useState<string | null>(null);
  const { accountingDays, today } = usage;
  const { daily, models } = useMemo(
    () => buildUsageAccountingView(accountingDays ?? [], today.day, range, role),
    [accountingDays, today.day, range, role],
  );
  const selectedDay =
    daily.find((entry) => entry.day === day) ??
    daily.findLast((entry) => entry.counts !== null) ??
    daily.at(-1);

  return (
    <SettingsSection title="Detailed token usage">
      {accountingDays === undefined ? (
        <p className="px-4 py-5 text-xs text-muted-foreground sm:px-5">
          This server does not provide detailed token usage.
        </p>
      ) : (
        <>
          <div className="space-y-2.5 border-b border-border/60 px-4 py-3 sm:px-5">
            <div className="flex flex-wrap gap-x-5 gap-y-2">
              <label className="flex items-center gap-2 text-xs font-medium">
                <span id={roleLabel}>Agent role</span>
                <select
                  className={selectClassName}
                  aria-labelledby={roleLabel}
                  value={role}
                  onChange={(event) => {
                    setRole(event.target.value === "child" ? "child" : "primary");
                    setDay(null);
                  }}
                >
                  <option value="primary">Primary agents</option>
                  <option value="child">Child agents</option>
                </select>
              </label>
              <label className="flex items-center gap-2 text-xs font-medium">
                <span id={rangeLabel}>Period</span>
                <select
                  className={selectClassName}
                  aria-labelledby={rangeLabel}
                  value={range}
                  onChange={(event) => {
                    const selected = ranges.find((value) => String(value) === event.target.value);
                    if (selected) setRange(selected);
                  }}
                >
                  {ranges.map((days) => (
                    <option key={days} value={days}>
                      Last {days} days
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              Counts can be incomplete. For example, Claude can report input before output is
              available or after a turn resumes.
            </p>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              Primary counts can include delegated work. Child counts cover work the provider
              reports separately.
            </p>
          </div>
          {selectedDay && models.length > 0 ? (
            <>
              <DailyUsageCharts days={daily} selectedDay={selectedDay} onSelectDay={setDay} />
              <RecordedModelsTable models={models} />
              <UsageRateCalculator key={role} models={models} />
            </>
          ) : (
            <p className="px-4 py-5 text-xs text-muted-foreground sm:px-5">
              No detailed usage recorded for this role and period.
            </p>
          )}
        </>
      )}
    </SettingsSection>
  );
});
