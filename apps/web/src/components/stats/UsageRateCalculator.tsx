import { useId, useState } from "react";

import {
  formatUsageModelLabel,
  formatUsageProviderLabel,
} from "../settings/usageStatsPresentation";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import type { RecordedAccountingModel } from "./usageAccountingPresentation";
import {
  estimateRecordedUsage,
  formatUsageEstimate,
  parseUsageRate,
  parseUsageRates,
  USAGE_RATE_FIELDS,
  type UsageRateInputs,
} from "./usageRateEstimate";

const EMPTY_RATES: UsageRateInputs = {
  input: "",
  cacheRead: "",
  cacheWrite: "",
  output: "",
};
const tokenFormat = new Intl.NumberFormat("en-US");

export function UsageRateCalculator({ models }: { models: readonly RecordedAccountingModel[] }) {
  const modelId = useId();
  const detailsId = useId();
  const errorId = useId();
  const [selectedKey, setSelectedKey] = useState("");
  const [rateInputs, setRateInputs] = useState(EMPTY_RATES);
  const [submitted, setSubmitted] = useState(false);

  const selectedModel = models.find((model) => model.key === selectedKey);
  const rates = submitted ? parseUsageRates(rateInputs) : null;
  const estimate = selectedModel && rates ? estimateRecordedUsage(selectedModel.rows, rates) : null;
  const canPrice = models.some(
    (model) => model.model !== "unknown" && model.counts.inputTokens > 0n,
  );

  return (
    <details className="group border-t border-border/60 px-4 py-3.5 sm:px-5">
      <summary className="cursor-pointer rounded-sm text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">
        API rate calculator
      </summary>
      {canPrice ? (
        <form
          className="mt-3 space-y-3 text-xs"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            setSubmitted(true);
          }}
        >
          <p id={detailsId} className="leading-relaxed text-muted-foreground">
            Enter API rates in USD per million tokens. The cache write rate applies to every write
            duration.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={modelId} className="font-medium">
              Provider and model
            </label>
            <select
              id={modelId}
              className="min-w-0 max-w-full rounded-lg border border-input bg-background px-2 py-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring"
              value={selectedModel?.key ?? ""}
              onChange={(event) => {
                setSelectedKey(event.target.value);
                setRateInputs(EMPTY_RATES);
                setSubmitted(false);
              }}
            >
              <option value="">Choose a model</option>
              {models.map(({ key, model, provider, counts }) => (
                <option
                  key={key}
                  value={key}
                  disabled={model === "unknown" || counts.inputTokens === 0n}
                >
                  {formatUsageProviderLabel(provider)} · {formatUsageModelLabel(model)}
                  {model === "unknown" || counts.inputTokens === 0n ? " · No estimate" : ""}
                </option>
              ))}
            </select>
          </div>
          {selectedModel && (
            <>
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                {USAGE_RATE_FIELDS.map(({ key, label }) => {
                  const invalid = submitted && parseUsageRate(rateInputs[key]) === null;
                  return (
                    <label key={key} className="flex min-w-0 flex-col gap-1.5 font-medium">
                      {label} rate
                      <Input
                        size="sm"
                        inputMode="decimal"
                        maxLength={24}
                        value={rateInputs[key]}
                        aria-invalid={invalid}
                        aria-describedby={invalid ? errorId : detailsId}
                        onChange={(event) => {
                          setRateInputs((current) => ({ ...current, [key]: event.target.value }));
                          setSubmitted(false);
                        }}
                      />
                    </label>
                  );
                })}
              </div>
              <Button size="sm" variant="outline" type="submit">
                Estimate
              </Button>
              {submitted && !rates && (
                <p id={errorId} role="alert" className="text-destructive">
                  Enter a rate from 0 to 1,000,000 in each field. Use up to six decimal places.
                </p>
              )}
            </>
          )}
          {estimate && estimate.pricedRows > 0 && (
            <div className="space-y-2 rounded-lg border border-border/60 bg-muted/25 p-3">
              <dl className="grid gap-3 sm:grid-cols-2">
                <div>
                  <dt className="text-muted-foreground">
                    Estimated API equivalent for recorded tokens
                  </dt>
                  <dd className="mt-1 text-base font-semibold tabular-nums">
                    {formatUsageEstimate(estimate.apiEquivalent, "truncate")}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">
                    Estimated net cache savings on recorded input
                  </dt>
                  <dd className="mt-1 text-base font-semibold tabular-nums">
                    {formatUsageEstimate(estimate.netCacheSavings)}
                  </dd>
                </div>
              </dl>
              <p className="leading-relaxed text-muted-foreground">
                The estimate covers {tokenFormat.format(estimate.pricedInputTokens)} recorded input
                tokens and {tokenFormat.format(estimate.pricedOutputTokens)} recorded output tokens
                for this model and role in the selected period. It is a lower bound at your rates.
                {estimate.daysWithoutRecordedOutput > 0 &&
                  ` Days with recorded input and no recorded output (${estimate.daysWithoutRecordedOutput}).`}
                {estimate.excludedRows > 0 &&
                  ` Days excluded because there was no recorded input (${estimate.excludedRows}).`}
              </p>
              <p className="leading-relaxed text-muted-foreground">
                Net cache savings compare measured cache read and write costs with the uncached
                input rate. Check your provider for actual charges.
              </p>
            </div>
          )}
        </form>
      ) : (
        <p className="mt-2.5 text-xs text-muted-foreground">
          An estimate needs a known model with recorded input.
        </p>
      )}
    </details>
  );
}
