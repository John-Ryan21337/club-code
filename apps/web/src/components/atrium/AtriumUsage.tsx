import { ChartNoAxesColumnIncreasingIcon } from "lucide-react";

import { formatProviderDriverKindLabel } from "../../providerModels";
import type { EnvironmentConnection } from "../../environments/runtime/connection";
import { useAtriumResource } from "./useAtriumResource";

export function AtriumUsage({ connection }: { connection: EnvironmentConnection }) {
  const { data, failed } = useAtriumResource(connection.client.server.getUsageStats, 30_000);
  const rows = new Map<string, { provider: string; role: string; outputTokens: number }>();
  if (data?.collectionEnabled) {
    for (const entry of data.accountingDays ?? []) {
      if (entry.day !== data.today.day) continue;
      const key = `${entry.provider}:${entry.role}`;
      const existing = rows.get(key);
      if (existing) {
        existing.outputTokens += entry.outputTokens;
      } else {
        rows.set(key, {
          provider: formatProviderDriverKindLabel(entry.provider),
          role: entry.role === "child" ? "Child agents" : "Primary agents",
          outputTokens: entry.outputTokens,
        });
      }
    }
  }

  return (
    <section className="rounded-xl border border-border bg-card px-4 py-3" aria-label="Usage today">
      <div className="flex items-center gap-2">
        <ChartNoAxesColumnIncreasingIcon className="size-4 text-muted-foreground" aria-hidden />
        <h3 className="font-medium">Usage today</h3>
      </div>
      {data?.collectionEnabled ? (
        <>
          <dl className="mt-3 grid grid-cols-2 gap-3 text-xs sm:grid-cols-3">
            <div>
              <dt className="text-muted-foreground">Output tokens</dt>
              <dd className="mt-0.5 font-medium tabular-nums">
                {data.today.outputTokens.toLocaleString()}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">User messages</dt>
              <dd className="mt-0.5 font-medium tabular-nums">
                {data.today.userMessages.toLocaleString()}
              </dd>
            </div>
          </dl>
          {rows.size > 0 ? (
            <dl className="mt-3 grid grid-cols-2 gap-3 border-t border-border/70 pt-3 text-xs sm:grid-cols-3">
              {[...rows].map(([key, row]) => (
                <div key={key}>
                  <dt className="text-muted-foreground">
                    {row.provider} · {row.role}
                  </dt>
                  <dd className="mt-0.5 font-medium tabular-nums">
                    {row.outputTokens.toLocaleString()} output tokens
                  </dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="mt-3 text-xs text-muted-foreground">
              No agent token counts available today.
            </p>
          )}
        </>
      ) : (
        <p className="mt-2 text-xs text-muted-foreground">
          {data ? "Usage collection is off." : failed ? "Usage is unavailable." : "Loading usage…"}
        </p>
      )}
      {data && failed ? (
        <p className="mt-2 text-xs text-muted-foreground">Usage could not refresh.</p>
      ) : null}
    </section>
  );
}
