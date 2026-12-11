import type {
  ServerProvider,
  ServerProviderRateLimitResetCreditError,
  ServerProviderRateLimitResetCreditOutcome,
} from "@cafecode/contracts";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";
import type { ProviderMaintenanceCapabilities } from "../providerMaintenance.ts";

export interface ServerProviderShape {
  readonly maintenanceCapabilities: ProviderMaintenanceCapabilities;
  readonly getSnapshot: Effect.Effect<ServerProvider>;
  readonly refresh: Effect.Effect<ServerProvider>;
  readonly refreshExplicit?: Effect.Effect<ServerProvider>;
  /**
   * Refresh account-scoped usage metadata without executing the provider's
   * binary health/authentication probes. Providers that do not expose a
   * bounded usage-only path omit this capability.
   */
  readonly refreshAccountUsage?: (options?: {
    readonly force?: boolean;
  }) => Effect.Effect<ServerProvider>;
  /**
   * Redeem one usage-limit reset credit and return both the upstream outcome
   * and the provider snapshot re-read afterwards. Providers whose accounts
   * cannot hold redeemable reset credits omit this capability entirely.
   *
   * Irreversible and operator-initiated only — no polling path may call it.
   */
  readonly consumeRateLimitResetCredit?: (input: {
    readonly attemptId: string;
    readonly creditId?: string;
  }) => Effect.Effect<
    {
      readonly outcome: ServerProviderRateLimitResetCreditOutcome;
      readonly snapshot: ServerProvider;
    },
    ServerProviderRateLimitResetCreditError
  >;
  readonly streamChanges: Stream.Stream<ServerProvider>;
}
