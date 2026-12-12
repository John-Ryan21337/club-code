import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { ThreadId, TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";
import { DEFAULT_GIT_TEXT_GENERATION_MODEL, ProviderOptionSelections } from "./model.ts";
import { ModelSelection } from "./orchestration.ts";
import { ProviderInstanceConfig, ProviderInstanceId } from "./providerInstance.ts";
import { EditorId } from "./editor.ts";
import {
  AutoNudgeMaxRounds,
  AutoNudgeMode,
  DEFAULT_AUTO_NUDGE_BACKGROUND_CONTINUATION,
  DEFAULT_AUTO_NUDGE_MAX_ROUNDS,
  DEFAULT_AUTO_NUDGE_MODE,
} from "./autoNudge.ts";
import { DEFAULT_HEXAGONS_BACKGROUND_PRESET_JSON } from "./defaultHexagonsBackground.ts";

export {
  AutoNudgeMaxRounds,
  AutoNudgeMode,
  DEFAULT_AUTO_NUDGE_BACKGROUND_CONTINUATION,
  DEFAULT_AUTO_NUDGE_MAX_ROUNDS,
  DEFAULT_AUTO_NUDGE_MODE,
  MAX_AUTO_NUDGE_MAX_ROUNDS,
  MIN_AUTO_NUDGE_MAX_ROUNDS,
} from "./autoNudge.ts";
export {
  CLUB_CODE_DEFAULT_HEXAGONS_BACKGROUND_PRESET,
  DEFAULT_HEXAGONS_BACKGROUND_PRESET_JSON,
} from "./defaultHexagonsBackground.ts";

// ── Client Settings (local-only) ───────────────────────────────

export const TimestampFormat = Schema.Literals(["locale", "12-hour", "24-hour"]);
export type TimestampFormat = typeof TimestampFormat.Type;
export const DEFAULT_TIMESTAMP_FORMAT: TimestampFormat = "locale";

/**
 * Per-renderer UI language. `system` resolves against the browser/OS locale,
 * while `dual` presents English and Japanese together for language learning.
 */
export const UiLanguagePreference = Schema.Literals(["system", "en", "ja", "dual"]);
export type UiLanguagePreference = typeof UiLanguagePreference.Type;
export const DEFAULT_UI_LANGUAGE: UiLanguagePreference = "system";

export const ChatCopyFormat = Schema.Literals(["markdown", "plainText"]);
export type ChatCopyFormat = typeof ChatCopyFormat.Type;
export const DEFAULT_CHAT_COPY_FORMAT: ChatCopyFormat = "markdown";

export const DefaultEditorSelection = Schema.Union([Schema.Literal("system-default"), EditorId]);
export type DefaultEditorSelection = typeof DefaultEditorSelection.Type;
export const DEFAULT_DEFAULT_EDITOR: DefaultEditorSelection = "system-default";

export const PowerSaveBlockerMode = Schema.Literals(["off", "during-chats", "always"]);
export type PowerSaveBlockerMode = typeof PowerSaveBlockerMode.Type;
export const DEFAULT_POWER_SAVE_BLOCKER_MODE: PowerSaveBlockerMode = "off";

export const DEFAULT_CONTINUE_BACKGROUND_ANIMATIONS = false;
export const DEFAULT_PROJECT_TELEMETRY_HIDE_UNAVAILABLE_GRAPHS = false;
/**
 * Per-device presentation override. `false` preserves the normal responsive
 * viewport behavior; `true` asks wide clients to use the existing mobile
 * layout branches too. Although this field shares the ClientSettings schema so
 * local persistence and settings profiles can decode it, renderer writes must
 * not forward it through the environment-wide client-settings RPC.
 */
export const DEFAULT_MOBILE_OPTIMIZED_PRESENTATION = false;
export const WorldClockStyle = Schema.Literals(["rainbow", "nixie", "analog", "led"]);
export type WorldClockStyle = typeof WorldClockStyle.Type;
export const WorldClockLocationId = Schema.Literals([
  "tokyo",
  "los-angeles",
  "new-york",
  "london",
  "paris",
  "berlin",
  "seoul",
  "singapore",
  "sydney",
  "honolulu",
  "dubai",
  "sao-paulo",
]);
export type WorldClockLocationId = typeof WorldClockLocationId.Type;
export const MAX_WORLD_CLOCK_LOCATIONS = 6;
export const WorldClockLocationIds = Schema.Array(WorldClockLocationId).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_WORLD_CLOCK_LOCATIONS),
  Schema.makeFilter((locationIds) =>
    new Set(locationIds).size === locationIds.length
      ? undefined
      : "must not contain duplicate clock locations",
  ),
);
export type WorldClockLocationIds = typeof WorldClockLocationIds.Type;
export const DEFAULT_WORLD_CLOCK_ENABLED = false;
export const DEFAULT_WORLD_CLOCK_STYLE: WorldClockStyle = "rainbow";
export const DEFAULT_WORLD_CLOCK_LOCATION_IDS: WorldClockLocationIds = [
  "tokyo",
  "los-angeles",
  "london",
];
export const DEFAULT_WORLD_CLOCK_WEATHER_ENABLED = false;
export const DEFAULT_SHOW_SIDEBAR_SEARCH = true;
export const DEFAULT_SHOW_SIDEBAR_MASCOT = true;
export const DEFAULT_SHOW_SIDEBAR_ATTRIBUTION = true;
export const DEFAULT_SHOW_COMPOSER_THREAD_AUTOMATION_CONTROLS = false;
export const DEFAULT_BRAND_WORDMARK_PREFIX = "Club";
export const DEFAULT_SIDEBAR_BRAND_IMAGE_DATA_URL = "";
export const DEFAULT_SIDEBAR_BRAND_IMAGE = null;
export const DEFAULT_APP_ACCENT_COLOR = "";
export const DEFAULT_THEME_ACCENT_COLOR = "";
export const MIN_SIDEBAR_STAR_SPEED = 0.25;
export const MAX_SIDEBAR_STAR_SPEED = 4;
export const DEFAULT_SIDEBAR_STAR_SPEED = 1;
export const DEFAULT_WORKFLOW_OBSERVATORY_ENABLED = true;
export const MIN_WORKFLOW_STALL_WARNING_SECONDS = 30;
export const MAX_WORKFLOW_STALL_WARNING_SECONDS = 3_600;
export const DEFAULT_WORKFLOW_STALL_WARNING_SECONDS = 180;
export const DEFAULT_PROVIDER_USAGE_WIDGET_ENABLED = false;
export const MIN_PROVIDER_USAGE_POLL_MINUTES = 1;
export const MAX_PROVIDER_USAGE_POLL_MINUTES = 5;
export const DEFAULT_PROVIDER_USAGE_POLL_MINUTES = 2;
export const DEFAULT_MODEL_PACING_ENABLED = false;
export const MIN_MODEL_PACING_RESERVE_PERCENT = 0;
export const MAX_MODEL_PACING_RESERVE_PERCENT = 50;
export const DEFAULT_MODEL_PACING_RESERVE_PERCENT = 10;
export const MAX_BRAND_WORDMARK_PREFIX_LENGTH = 64;
export const MAX_SIDEBAR_BRAND_IMAGE_FILE_BYTES = 1_000_000;
export const MAX_SIDEBAR_BRAND_IMAGE_DATA_URL_LENGTH =
  Math.ceil((MAX_SIDEBAR_BRAND_IMAGE_FILE_BYTES * 4) / 3) + 128;
export const MAX_SIDEBAR_BRAND_IMAGE_DIMENSION = 4096;
export const MAX_SIDEBAR_BRAND_IMAGE_PIXEL_COUNT = 16_777_216;
export const MAX_SIDEBAR_BRAND_IMAGE_ID_LENGTH = 96;
export const MAX_SIDEBAR_BRAND_IMAGE_URL_LENGTH = 256;
export const SidebarBrandImageId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(MAX_SIDEBAR_BRAND_IMAGE_ID_LENGTH),
  Schema.isPattern(/^sha256-[a-f0-9]{64}\.(?:gif|jpe?g|png|webp)$/),
);
export type SidebarBrandImageId = typeof SidebarBrandImageId.Type;
export const SidebarBrandImageMimeType = Schema.Literals([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
export type SidebarBrandImageMimeType = typeof SidebarBrandImageMimeType.Type;
export const SidebarBrandImageAsset = Schema.Struct({
  id: SidebarBrandImageId,
  url: TrimmedNonEmptyString.check(
    Schema.isMaxLength(MAX_SIDEBAR_BRAND_IMAGE_URL_LENGTH),
    Schema.isPattern(
      /^\/api\/branding\/sidebar-image\/sha256-[a-f0-9]{64}\.(?:gif|jpe?g|png|webp)$/,
    ),
  ),
  mimeType: SidebarBrandImageMimeType,
  width: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: MAX_SIDEBAR_BRAND_IMAGE_DIMENSION }),
  ),
  height: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: MAX_SIDEBAR_BRAND_IMAGE_DIMENSION }),
  ),
  sizeBytes: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: MAX_SIDEBAR_BRAND_IMAGE_FILE_BYTES }),
  ),
});
export type SidebarBrandImageAsset = typeof SidebarBrandImageAsset.Type;
export const SidebarStarSpeed = Schema.Number.check(
  Schema.isBetween({
    minimum: MIN_SIDEBAR_STAR_SPEED,
    maximum: MAX_SIDEBAR_STAR_SPEED,
  }),
);
export type SidebarStarSpeed = typeof SidebarStarSpeed.Type;
export const WorkflowStallWarningSeconds = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_WORKFLOW_STALL_WARNING_SECONDS,
    maximum: MAX_WORKFLOW_STALL_WARNING_SECONDS,
  }),
);
export type WorkflowStallWarningSeconds = typeof WorkflowStallWarningSeconds.Type;
export const ProviderUsagePollMinutes = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_PROVIDER_USAGE_POLL_MINUTES,
    maximum: MAX_PROVIDER_USAGE_POLL_MINUTES,
  }),
);
export type ProviderUsagePollMinutes = typeof ProviderUsagePollMinutes.Type;
export const ModelPacingReservePercent = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_MODEL_PACING_RESERVE_PERCENT,
    maximum: MAX_MODEL_PACING_RESERVE_PERCENT,
  }),
);
export type ModelPacingReservePercent = typeof ModelPacingReservePercent.Type;

export const MIN_AMBIENT_OPACITY = 0.05;
export const MAX_AMBIENT_OPACITY = 1;
export const DEFAULT_AMBIENT_OPACITY = 0.35;
export const MIN_FALLING_EFFECT_SPEED = 0.25;
export const MAX_FALLING_EFFECT_SPEED = 4;
export const DEFAULT_FALLING_EFFECT_SPEED = 1;
/**
 * Non-Walk Matrix modes scale their existing glyph-size variation around this
 * baseline. Rain and snow retain their independent drop/flake geometry.
 */
export const MIN_FALLING_EFFECT_MATRIX_BASE_FONT_SIZE = 1;
export const MAX_FALLING_EFFECT_MATRIX_BASE_FONT_SIZE = 72;
export const DEFAULT_FALLING_EFFECT_MATRIX_BASE_FONT_SIZE = 14;
export const FallingEffectMatrixBaseFontSize = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_FALLING_EFFECT_MATRIX_BASE_FONT_SIZE,
    maximum: MAX_FALLING_EFFECT_MATRIX_BASE_FONT_SIZE,
  }),
);
export type FallingEffectMatrixBaseFontSize = typeof FallingEffectMatrixBaseFontSize.Type;
/**
 * Independent hue-cycle multiplier. The upper bound is intentionally high
 * enough for a visible shimmer, but changes no particle or canvas draw budget.
 */
export const MIN_FALLING_EFFECT_MATRIX_COLOR_CYCLE_SPEED = 0.25;
export const MAX_FALLING_EFFECT_MATRIX_COLOR_CYCLE_SPEED = 64;
export const DEFAULT_FALLING_EFFECT_MATRIX_COLOR_CYCLE_SPEED = 1;
export const MIN_FALLING_EFFECT_DENSITY = 0.5;
/**
 * Matrix Walk can opt into a denser bounded source pool. The prior 2.5x
 * ceiling made the maximum pool one quarter of the requested high-density
 * range. Snow/rain retain their independent renderer caps.
 */
export const MAX_FALLING_EFFECT_DENSITY = 10;
export const DEFAULT_FALLING_EFFECT_DENSITY = 1;
/**
 * Aggregate output-token activity is a live operational input. Keep it off
 * until the operator explicitly allows the atmosphere to observe that
 * privacy-safe numeric signal.
 */
export const DEFAULT_FALLING_EFFECT_USAGE_REACTIVE = false;
/**
 * Probability that a Matrix stream uses the Japanese glyph pool and Japanese
 * live-work terms. The remainder use Roman glyphs and English live-work terms.
 */
export const MIN_FALLING_EFFECT_JAPANESE_RATIO = 0;
export const MAX_FALLING_EFFECT_JAPANESE_RATIO = 1;
export const DEFAULT_FALLING_EFFECT_JAPANESE_RATIO = 0.45;
export const DEFAULT_FALLING_EFFECT_2CH_ENRICHED = false;
/**
 * Live work vocabulary is deliberately opt-in because even bounded filenames
 * and provider-reported task categories can reveal project context to someone
 * looking at the screen.
 */
export const DEFAULT_FALLING_EFFECT_LIVE_WORK_VOCABULARY = false;
/**
 * Provider-observed Matrix activity pulses/links are opt-in because even
 * category-only activity timing can reveal when project work is happening.
 */
export const DEFAULT_FALLING_EFFECT_ACTIVITY_LINKS = false;
/**
 * Category inputs remain enabled by default so enabling the master activity
 * links switch preserves the pre-filter behavior for older settings documents.
 */
export const DEFAULT_FALLING_EFFECT_ACTIVITY_LINK_NETWORK_ENABLED = true;
export const DEFAULT_FALLING_EFFECT_ACTIVITY_LINK_DATABASE_ENABLED = true;
export const DEFAULT_FALLING_EFFECT_ACTIVITY_LINK_BUILD_ENABLED = true;
export const DEFAULT_FALLING_EFFECT_ACTIVITY_LINK_AGENT_ENABLED = true;
export const DEFAULT_FALLING_EFFECT_ACTIVITY_LINK_WORK_ENABLED = true;
export const FallingEffectActivityLinkColorMode = Schema.Literals(["random", "matrix"]);
export type FallingEffectActivityLinkColorMode = typeof FallingEffectActivityLinkColorMode.Type;
export const DEFAULT_FALLING_EFFECT_ACTIVITY_LINK_COLOR_MODE: FallingEffectActivityLinkColorMode =
  "random";
/**
 * Controls only how long an already verified exact provider route remains
 * visible. It never creates activity events or claims measured throughput.
 */
export const MIN_FALLING_EFFECT_ACTIVITY_LINK_RETENTION_SECONDS = 8;
export const MAX_FALLING_EFFECT_ACTIVITY_LINK_RETENTION_SECONDS = 120;
export const DEFAULT_FALLING_EFFECT_ACTIVITY_LINK_RETENTION_SECONDS = 30;
export const FallingEffectActivityLinkRetentionSeconds = Schema.Number.check(
  Schema.isInt(),
  Schema.isBetween({
    minimum: MIN_FALLING_EFFECT_ACTIVITY_LINK_RETENTION_SECONDS,
    maximum: MAX_FALLING_EFFECT_ACTIVITY_LINK_RETENTION_SECONDS,
  }),
);
export type FallingEffectActivityLinkRetentionSeconds =
  typeof FallingEffectActivityLinkRetentionSeconds.Type;

export const HexColor = TrimmedNonEmptyString.check(Schema.isPattern(/^#[0-9A-Fa-f]{6}$/)).pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transformOrFail({
      decode: (value) => Effect.succeed(value.toLowerCase()),
      encode: (value) => Effect.succeed(value.toLowerCase()),
    }),
  ),
);
export type HexColor = typeof HexColor.Type;

export const AmbientColor = Schema.Union([Schema.Literal("auto"), HexColor]);
export type AmbientColor = typeof AmbientColor.Type;
export const DEFAULT_AMBIENT_COLOR: AmbientColor = "auto";

export const AmbientOpacity = Schema.Number.check(
  Schema.isBetween({
    minimum: MIN_AMBIENT_OPACITY,
    maximum: MAX_AMBIENT_OPACITY,
  }),
);
export type AmbientOpacity = typeof AmbientOpacity.Type;

export const FallingEffectKind = Schema.Literals(["snow", "rain", "matrix"]);
export type FallingEffectKind = typeof FallingEffectKind.Type;
export const MAX_HEXAGONS_BACKGROUND_PRESET_JSON_LENGTH = 32_768;
export const HexagonsBackgroundPresetJson = TrimmedNonEmptyString.check(
  Schema.isMaxLength(MAX_HEXAGONS_BACKGROUND_PRESET_JSON_LENGTH),
);
export type HexagonsBackgroundPresetJson = typeof HexagonsBackgroundPresetJson.Type;
export const MIN_AMBIENT_BACKGROUND_SURFACE_OPACITY = 0;
export const MAX_AMBIENT_BACKGROUND_SURFACE_OPACITY = 1;
export const DEFAULT_AMBIENT_BACKGROUND_MANUSCRIPT_OPACITY = 0.58;
export const DEFAULT_AMBIENT_BACKGROUND_SIDEBAR_OPACITY = 0.68;
export const AmbientBackgroundSurfaceOpacity = Schema.Number.check(
  Schema.isBetween({
    minimum: MIN_AMBIENT_BACKGROUND_SURFACE_OPACITY,
    maximum: MAX_AMBIENT_BACKGROUND_SURFACE_OPACITY,
  }),
);
export type AmbientBackgroundSurfaceOpacity = typeof AmbientBackgroundSurfaceOpacity.Type;
export const DEFAULT_HEXAGONS_BACKGROUND_ENABLED = false;
export const DEFAULT_FALLING_EFFECTS_ENABLED = false;
/** The Atmosphere Console is opt-in on fresh and legacy-default profiles. */
export const DEFAULT_ATMOSPHERE_CONSOLE_ENABLED = false;
/**
 * Cinema media stays visually unobstructed unless the user explicitly opts
 * into a clipped, pointer-transparent copy of the selected falling effect.
 */
export const DEFAULT_FALLING_EFFECTS_OVER_CINEMA_ENABLED = false;
export const DEFAULT_FALLING_EFFECT_KIND: FallingEffectKind = "rain";
export const DEFAULT_HARDWARE_LIGHTING_SYNC_ENABLED = false;
export const DEFAULT_HARDWARE_LIGHTING_CONTROLLER_IDS: readonly string[] = [];
export const DEFAULT_HARDWARE_LIGHTING_BRIGHTNESS = 1;
export const DEFAULT_HARDWARE_LIGHTING_RESTORE_ON_DISABLE = true;
export const HardwareLightingControllerIds = Schema.Array(
  Schema.String.check(
    Schema.isMinLength(16),
    Schema.isMaxLength(64),
    Schema.isPattern(/^[a-f0-9]+$/u),
  ),
).check(
  Schema.isMaxLength(64),
  Schema.makeFilter((ids) =>
    new Set(ids).size === ids.length ? undefined : "must not contain duplicate controller IDs",
  ),
);
export const HardwareLightingBrightness = Schema.Number.check(
  Schema.isBetween({ minimum: 0.05, maximum: 1 }),
);

/**
 * Matrix-only palette behavior. "fixed" preserves the original configured,
 * theme-aware color for settings documents written before this field existed.
 * Existing "rainbow" and "music-reactive" values remain the uniform modes;
 * their "-extra" counterparts use a deterministic hue phase per Matrix stream.
 */
export const FallingEffectMatrixColorMode = Schema.Literals([
  "fixed",
  "rainbow",
  "rainbow-extra",
  "music-reactive",
  "music-reactive-extra",
]);
export type FallingEffectMatrixColorMode = typeof FallingEffectMatrixColorMode.Type;
export const DEFAULT_FALLING_EFFECT_MATRIX_COLOR_MODE: FallingEffectMatrixColorMode = "fixed";

export const FallingEffectMatrixColorCycleSpeed = Schema.Number.check(
  Schema.isBetween({
    minimum: MIN_FALLING_EFFECT_MATRIX_COLOR_CYCLE_SPEED,
    maximum: MAX_FALLING_EFFECT_MATRIX_COLOR_CYCLE_SPEED,
  }),
);
export type FallingEffectMatrixColorCycleSpeed = typeof FallingEffectMatrixColorCycleSpeed.Type;

/**
 * Historical Matrix naming is retained for stored-settings compatibility, but
 * the projection applies to snow and rain as well as Matrix glyph streams.
 */
export const FallingEffectMatrixMotionMode = Schema.Literals([
  "flat",
  "forward",
  "reverse",
  "tunnel",
  "walk-forward",
  "walk-reverse",
]);
export type FallingEffectMatrixMotionMode = typeof FallingEffectMatrixMotionMode.Type;
export const DEFAULT_FALLING_EFFECT_MATRIX_MOTION_MODE: FallingEffectMatrixMotionMode = "flat";

/**
 * Walk endpoint controls and rendered Matrix font strings use whole-pixel
 * buckets. Projection still interpolates depth and position continuously
 * between the selected endpoints.
 */
export const MIN_FALLING_EFFECT_MATRIX_WALK_FONT_SIZE = 1;
export const MAX_FALLING_EFFECT_MATRIX_WALK_FONT_SIZE = 144;
export const FALLING_EFFECT_MATRIX_WALK_FONT_SIZE_STEP = 1;
/**
 * Older builds accepted two-decimal endpoint settings as low as 0.01px.
 * Continue decoding those persisted values so an upgrade never discards the
 * rest of client-settings.json; the UI and glyph cache normalize new work onto
 * the cheaper whole-pixel grid.
 */
const LEGACY_FALLING_EFFECT_MATRIX_WALK_FONT_SIZE_MINIMUM = 0.01;
const LEGACY_FALLING_EFFECT_MATRIX_WALK_FONT_SIZE_PRECISION = 0.01;
export const DEFAULT_FALLING_EFFECT_MATRIX_WALK_START_FONT_SIZE = 1;
export const DEFAULT_FALLING_EFFECT_MATRIX_WALK_END_FONT_SIZE = 72;
export const FallingEffectMatrixWalkFontSize = Schema.Number.check(
  Schema.isMultipleOf(LEGACY_FALLING_EFFECT_MATRIX_WALK_FONT_SIZE_PRECISION),
  Schema.isBetween({
    minimum: LEGACY_FALLING_EFFECT_MATRIX_WALK_FONT_SIZE_MINIMUM,
    maximum: MAX_FALLING_EFFECT_MATRIX_WALK_FONT_SIZE,
  }),
);
export type FallingEffectMatrixWalkFontSize = typeof FallingEffectMatrixWalkFontSize.Type;

/**
 * Walk streams complete their depth/font lifecycle after falling this
 * percentage of the viewport. Keeping this independent from absolute Y lets
 * streams spawn throughout the background without forcing a top-to-bottom
 * traversal.
 */
export const MIN_FALLING_EFFECT_MATRIX_WALK_LIFECYCLE_PERCENT = 5;
export const MAX_FALLING_EFFECT_MATRIX_WALK_LIFECYCLE_PERCENT = 100;
export const DEFAULT_FALLING_EFFECT_MATRIX_WALK_LIFECYCLE_PERCENT = 30;
export const FallingEffectMatrixWalkLifecyclePercent = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_FALLING_EFFECT_MATRIX_WALK_LIFECYCLE_PERCENT,
    maximum: MAX_FALLING_EFFECT_MATRIX_WALK_LIFECYCLE_PERCENT,
  }),
);
export type FallingEffectMatrixWalkLifecyclePercent =
  typeof FallingEffectMatrixWalkLifecyclePercent.Type;

/**
 * Signed horizontal velocity is derived from each stream's distance from the
 * viewport center: centered streams barely drift and edge streams fan outward.
 */
export const MIN_FALLING_EFFECT_MATRIX_CENTER_WIND_INTENSITY = 0;
export const MAX_FALLING_EFFECT_MATRIX_CENTER_WIND_INTENSITY = 10;
export const DEFAULT_FALLING_EFFECT_MATRIX_CENTER_WIND_INTENSITY = 4;
export const FallingEffectMatrixCenterWindIntensity = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_FALLING_EFFECT_MATRIX_CENTER_WIND_INTENSITY,
    maximum: MAX_FALLING_EFFECT_MATRIX_CENTER_WIND_INTENSITY,
  }),
);
export type FallingEffectMatrixCenterWindIntensity =
  typeof FallingEffectMatrixCenterWindIntensity.Type;

export const FallingEffectSpeed = Schema.Number.check(
  Schema.isBetween({
    minimum: MIN_FALLING_EFFECT_SPEED,
    maximum: MAX_FALLING_EFFECT_SPEED,
  }),
);
export type FallingEffectSpeed = typeof FallingEffectSpeed.Type;

export const FallingEffectDensity = Schema.Number.check(
  Schema.isBetween({
    minimum: MIN_FALLING_EFFECT_DENSITY,
    maximum: MAX_FALLING_EFFECT_DENSITY,
  }),
);
export type FallingEffectDensity = typeof FallingEffectDensity.Type;

export const FallingEffectJapaneseRatio = Schema.Number.check(
  Schema.isBetween({
    minimum: MIN_FALLING_EFFECT_JAPANESE_RATIO,
    maximum: MAX_FALLING_EFFECT_JAPANESE_RATIO,
  }),
);
export type FallingEffectJapaneseRatio = typeof FallingEffectJapaneseRatio.Type;

export const YouTubeVideoId = TrimmedNonEmptyString.check(Schema.isPattern(/^[A-Za-z0-9_-]{11}$/));
export type YouTubeVideoId = typeof YouTubeVideoId.Type;
export const YouTubePlaylistId = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{10,80}$/),
);
export type YouTubePlaylistId = typeof YouTubePlaylistId.Type;
const YouTubeVideoSource = Schema.Struct({
  kind: Schema.Literal("video"),
  id: YouTubeVideoId,
});
const YouTubePlaylistSource = Schema.Struct({
  kind: Schema.Literal("playlist"),
  id: YouTubePlaylistId,
  videoId: Schema.optionalKey(YouTubeVideoId),
});
export const YouTubeSource = Schema.NullOr(
  Schema.Union([YouTubeVideoSource, YouTubePlaylistSource]),
);
export type YouTubeSource = typeof YouTubeSource.Type;

export const SpotifyEntityType = Schema.Literals([
  "album",
  "artist",
  "episode",
  "playlist",
  "show",
  "track",
]);
export type SpotifyEntityType = typeof SpotifyEntityType.Type;
export const SpotifyEntityId = TrimmedNonEmptyString.check(Schema.isPattern(/^[A-Za-z0-9]{22}$/));
export type SpotifyEntityId = typeof SpotifyEntityId.Type;
export const SpotifySource = Schema.Struct({
  kind: Schema.Literal("spotify"),
  entityType: SpotifyEntityType,
  id: SpotifyEntityId,
});
export type SpotifySource = typeof SpotifySource.Type;
export const AmbientVideoSource = Schema.NullOr(
  Schema.Union([YouTubeVideoSource, YouTubePlaylistSource, SpotifySource]),
);
export type AmbientVideoSource = typeof AmbientVideoSource.Type;

export const AmbientMediaLayoutMode = Schema.Literals(["preset", "custom"]);
export type AmbientMediaLayoutMode = typeof AmbientMediaLayoutMode.Type;
export const AmbientMediaPresetPlacement = Schema.Literals(["bottom-left", "bottom-right"]);
export type AmbientMediaPresetPlacement = typeof AmbientMediaPresetPlacement.Type;
export const AmbientMediaPresetSize = Schema.Literals(["small", "medium", "large"]);
export type AmbientMediaPresetSize = typeof AmbientMediaPresetSize.Type;
/**
 * Shared presentation preference for the ambient video panel. Browser/native
 * fullscreen remains transient because it is controlled by the host player.
 */
export const AmbientVideoPresentationMode = Schema.Literals(["floating", "cinema"]);
export type AmbientVideoPresentationMode = typeof AmbientVideoPresentationMode.Type;

export const DEFAULT_AMBIENT_VIDEO_ENABLED = false;
export const DEFAULT_AMBIENT_VIDEO_SOURCE: AmbientVideoSource = null;
export const DEFAULT_AMBIENT_VIDEO_LAYOUT_MODE: AmbientMediaLayoutMode = "preset";
export const DEFAULT_AMBIENT_VIDEO_PRESET_PLACEMENT: AmbientMediaPresetPlacement = "bottom-right";
export const DEFAULT_AMBIENT_VIDEO_PRESET_SIZE: AmbientMediaPresetSize = "medium";
export const DEFAULT_AMBIENT_VIDEO_PRESENTATION_MODE: AmbientVideoPresentationMode = "floating";
export const DEFAULT_AMBIENT_VIDEO_GLOW_ENABLED = false;
export const AmbientVideoGlowMode = Schema.Literals(["fixed", "adaptive"]);
export type AmbientVideoGlowMode = typeof AmbientVideoGlowMode.Type;
/** Existing profiles retain the original single-color glow unless the user
 * explicitly opts into artwork-derived edge colors. */
export const DEFAULT_AMBIENT_VIDEO_GLOW_MODE: AmbientVideoGlowMode = "fixed";

// Ambient images intentionally use their own authenticated route and metadata
// type instead of overloading sidebar branding. The upload pipeline accepts up
// to 10 MiB of encoded image data and must additionally enforce total-pixel and
// GIF work budgets from the ambient-media threat model before it creates one of
// these records.
export const MAX_AMBIENT_IMAGE_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_AMBIENT_IMAGE_DIMENSION = 4096;
export const MAX_AMBIENT_IMAGE_PIXEL_COUNT = 16_777_216;
export const MAX_AMBIENT_IMAGE_ID_LENGTH = 96;
export const MAX_AMBIENT_IMAGE_URL_LENGTH = 256;
export const AmbientImageAssetId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(MAX_AMBIENT_IMAGE_ID_LENGTH),
  Schema.isPattern(/^sha256-[a-f0-9]{64}\.(?:gif|jpe?g|png|webp)$/),
);
export type AmbientImageAssetId = typeof AmbientImageAssetId.Type;
export const AmbientImageMimeType = Schema.Literals([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
export type AmbientImageMimeType = typeof AmbientImageMimeType.Type;
const AmbientImageAssetFields = Schema.Struct({
  id: AmbientImageAssetId,
  url: TrimmedNonEmptyString.check(
    Schema.isMaxLength(MAX_AMBIENT_IMAGE_URL_LENGTH),
    Schema.isPattern(/^\/api\/ambient-media\/image\/sha256-[a-f0-9]{64}\.(?:gif|jpe?g|png|webp)$/),
  ),
  mimeType: AmbientImageMimeType,
  width: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_AMBIENT_IMAGE_DIMENSION })),
  height: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_AMBIENT_IMAGE_DIMENSION })),
  sizeBytes: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: MAX_AMBIENT_IMAGE_FILE_BYTES }),
  ),
});
const ambientImageMimeTypeForId = (id: AmbientImageAssetId): AmbientImageMimeType => {
  const extension = id.slice(id.lastIndexOf(".") + 1);
  switch (extension) {
    case "gif":
      return "image/gif";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "png":
      return "image/png";
    case "webp":
      return "image/webp";
    default:
      // `AmbientImageAssetId` already proves this cannot happen. Keep the
      // mapping total so changing the ID schema requires updating this check.
      throw new Error("unsupported ambient image extension");
  }
};
export const AmbientImageAsset = AmbientImageAssetFields.check(
  Schema.makeFilter((asset) =>
    asset.url === `/api/ambient-media/image/${asset.id}` &&
    asset.mimeType === ambientImageMimeTypeForId(asset.id) &&
    asset.width * asset.height <= MAX_AMBIENT_IMAGE_PIXEL_COUNT
      ? undefined
      : "must use a matching authenticated asset URL and MIME type within the ambient image pixel budget",
  ),
);
export type AmbientImageAsset = typeof AmbientImageAsset.Type;

export const DEFAULT_AMBIENT_IMAGE_ENABLED = false;
export const DEFAULT_AMBIENT_IMAGE_ASSET: AmbientImageAsset | null = null;
/** A deliberately small persistent queue. The source directory and its file
 * paths are never part of settings; each entry is an authenticated,
 * content-addressed server asset. */
export const MAX_AMBIENT_IMAGE_CYCLE_ASSETS = 24;
export const AmbientImageCycleAssets = Schema.Array(AmbientImageAsset).check(
  Schema.isMaxLength(MAX_AMBIENT_IMAGE_CYCLE_ASSETS),
  Schema.makeFilter((assets) =>
    new Set(assets.map((asset) => asset.id)).size === assets.length
      ? undefined
      : "must not contain duplicate image assets",
  ),
);
export type AmbientImageCycleAssets = typeof AmbientImageCycleAssets.Type;
export const MIN_AMBIENT_IMAGE_CYCLE_SECONDS = 3;
export const MAX_AMBIENT_IMAGE_CYCLE_SECONDS = 3_600;
export const AmbientImageCycleSeconds = Schema.Number.check(
  Schema.isBetween({
    minimum: MIN_AMBIENT_IMAGE_CYCLE_SECONDS,
    maximum: MAX_AMBIENT_IMAGE_CYCLE_SECONDS,
  }),
);
export type AmbientImageCycleSeconds = typeof AmbientImageCycleSeconds.Type;
export const AmbientImagePresentationMode = Schema.Literals(["floating", "theater"]);
export type AmbientImagePresentationMode = typeof AmbientImagePresentationMode.Type;
export const DEFAULT_AMBIENT_IMAGE_CYCLE_ASSETS: AmbientImageCycleAssets = [];
export const DEFAULT_AMBIENT_IMAGE_CYCLE_ENABLED = false;
export const DEFAULT_AMBIENT_IMAGE_CYCLE_SECONDS = 20;
export const DEFAULT_AMBIENT_IMAGE_PRESENTATION_MODE: AmbientImagePresentationMode = "floating";
export const DEFAULT_AMBIENT_IMAGE_LAYOUT_MODE: AmbientMediaLayoutMode = "preset";
export const DEFAULT_AMBIENT_IMAGE_PRESET_PLACEMENT: AmbientMediaPresetPlacement = "bottom-left";
export const DEFAULT_AMBIENT_IMAGE_PRESET_SIZE: AmbientMediaPresetSize = "medium";
export const DEFAULT_AMBIENT_IMAGE_GLOW_ENABLED = false;

// ── Ambiance (decorative weather layer) ────────────────────────────
//
// Purely cosmetic renderer state: an animated weather canvas drawn over the
// app chrome. Off by default so fresh installs keep the plain sidebar stars.
// All values are client settings so every connected renderer (Electron and
// browser) shares the same ambiance once the backend syncs client settings.
export const AmbianceEffect = Schema.Literals(["stars", "rain", "snow", "matrix", "fire"]);
export type AmbianceEffect = typeof AmbianceEffect.Type;
export const DEFAULT_AMBIANCE_ENABLED = false;
export const DEFAULT_AMBIANCE_EFFECT: AmbianceEffect = "rain";
export const MIN_AMBIANCE_INTENSITY = 0;
export const MAX_AMBIANCE_INTENSITY = 1;
export const DEFAULT_AMBIANCE_INTENSITY = 0.55;
export const AmbianceIntensity = Schema.Number.check(
  Schema.isBetween({
    minimum: MIN_AMBIANCE_INTENSITY,
    maximum: MAX_AMBIANCE_INTENSITY,
  }),
);
export type AmbianceIntensity = typeof AmbianceIntensity.Type;
// How much of the thread run the weather is allowed to react to:
// "off" ignores thread state entirely, "session" follows session lifecycle
// (starting/running/error/...), and "live" adds activity signals such as tool
// bursts, approval holds, and completion clears.
export const AmbianceReactMode = Schema.Literals(["off", "session", "live"]);
export type AmbianceReactMode = typeof AmbianceReactMode.Type;
export const DEFAULT_AMBIANCE_REACT_MODE: AmbianceReactMode = "live";
export const DEFAULT_AMBIANCE_SURFACE_SIDEBAR = true;
export const DEFAULT_AMBIANCE_SURFACE_THREAD = true;
export const DEFAULT_AMBIANCE_SURFACE_COMPOSER = true;
// Empty string means "follow the accent color configured in Appearance".
export const DEFAULT_AMBIANCE_COLOR = "";

export const SidebarProjectSortOrder = Schema.Literals(["updated_at", "created_at", "manual"]);
export type SidebarProjectSortOrder = typeof SidebarProjectSortOrder.Type;
export const DEFAULT_SIDEBAR_PROJECT_SORT_ORDER: SidebarProjectSortOrder = "updated_at";

export const SidebarThreadSortOrder = Schema.Literals(["updated_at", "created_at"]);
export type SidebarThreadSortOrder = typeof SidebarThreadSortOrder.Type;
export const DEFAULT_SIDEBAR_THREAD_SORT_ORDER: SidebarThreadSortOrder = "updated_at";

export const SidebarProjectGroupingMode = Schema.Literals([
  "repository",
  "repository_path",
  "separate",
]);
export type SidebarProjectGroupingMode = typeof SidebarProjectGroupingMode.Type;
export const DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE: SidebarProjectGroupingMode = "repository";
export const MIN_SIDEBAR_THREAD_PREVIEW_COUNT = 1;
export const MAX_SIDEBAR_THREAD_PREVIEW_COUNT = 15;
export const SidebarThreadPreviewCount = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_SIDEBAR_THREAD_PREVIEW_COUNT,
    maximum: MAX_SIDEBAR_THREAD_PREVIEW_COUNT,
  }),
);
export type SidebarThreadPreviewCount = typeof SidebarThreadPreviewCount.Type;
export const DEFAULT_SIDEBAR_THREAD_PREVIEW_COUNT: SidebarThreadPreviewCount = 6;

export const ClientSettingsSchema = Schema.Struct({
  autoOpenPlanSidebar: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  uiLanguage: UiLanguagePreference.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_UI_LANGUAGE)),
  ),
  // Per-device first-run flow. `onboardingCompleted` gates the full-screen
  // onboarding surface so it only appears on a fresh install (and never loops
  // back to itself once finished or skipped). `dismissedFirstRunHints` holds
  // the keys of the small post-onboarding nudges (e.g. "add your first
  // project") the user has dismissed — mirrors the
  // `dismissedProviderUpdateNotificationKeys` pattern so hints never resurface.
  onboardingCompleted: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  dismissedFirstRunHints: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  // Per-device: surface system notifications when a thread finishes running
  // (native notifications in the desktop app, Web Push in browsers). Off by
  // default; enabling may prompt for OS-level notification permission.
  notificationsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  // Completion audio is deliberately per-device and opt-in. Speech is limited
  // to the fixed phrases implemented by the local renderer/desktop bridge.
  completionAlertSoundEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  completionAlertSpeechEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  // Original synthesized station-style pre-announcement chime played before
  // the spoken alert. It is audible only while the spoken alert itself is
  // enabled, so defaulting it on does not make a fresh install noisy.
  completionAlertSpeechChimeEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  completionAlertLanguage: Schema.Literals(["en", "ja", "dual"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("en" as const)),
  ),
  completionAlertEnglishVoiceGender: Schema.Literals(["female", "male"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("female" as const)),
  ),
  completionAlertJapaneseVoiceGender: Schema.Literals(["female", "male"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("female" as const)),
  ),
  completionAlertDualStereoOrder: Schema.Literals(["ja-left-en-right", "en-left-ja-right"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("ja-left-en-right" as const)),
  ),
  confirmThreadArchive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  confirmThreadDelete: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  dismissedProviderUpdateNotificationKeys: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  diffIgnoreWhitespace: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  diffWordWrap: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  continueBackgroundAnimations: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_CONTINUE_BACKGROUND_ANIMATIONS)),
  ),
  projectTelemetryHideUnavailableGraphs: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROJECT_TELEMETRY_HIDE_UNAVAILABLE_GRAPHS)),
  ),
  mobileOptimizedPresentation: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_MOBILE_OPTIMIZED_PRESENTATION)),
  ),
  worldClockEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_WORLD_CLOCK_ENABLED)),
  ),
  worldClockStyle: WorldClockStyle.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_WORLD_CLOCK_STYLE)),
  ),
  worldClockLocationIds: WorldClockLocationIds.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_WORLD_CLOCK_LOCATION_IDS)),
  ),
  // Network consent is persisted through this schema for compatibility, but
  // the web renderer must keep it local and must not sync it between clients.
  worldClockWeatherEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_WORLD_CLOCK_WEATHER_ENABLED)),
  ),
  hexagonsBackgroundEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_HEXAGONS_BACKGROUND_ENABLED)),
  ),
  hexagonsBackgroundPresetJson: Schema.NullOr(HexagonsBackgroundPresetJson).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_HEXAGONS_BACKGROUND_PRESET_JSON)),
  ),
  ambientBackgroundManuscriptOpacity: AmbientBackgroundSurfaceOpacity.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_BACKGROUND_MANUSCRIPT_OPACITY)),
  ),
  ambientBackgroundSidebarOpacity: AmbientBackgroundSurfaceOpacity.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_BACKGROUND_SIDEBAR_OPACITY)),
  ),
  fallingEffectsEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_FALLING_EFFECTS_ENABLED)),
  ),
  atmosphereConsoleEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_ATMOSPHERE_CONSOLE_ENABLED)),
  ),
  fallingEffectsOverCinemaEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_FALLING_EFFECTS_OVER_CINEMA_ENABLED)),
  ),
  hardwareLightingSyncEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_HARDWARE_LIGHTING_SYNC_ENABLED)),
  ),
  hardwareLightingControllerIds: HardwareLightingControllerIds.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_HARDWARE_LIGHTING_CONTROLLER_IDS)),
  ),
  hardwareLightingBrightness: HardwareLightingBrightness.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_HARDWARE_LIGHTING_BRIGHTNESS)),
  ),
  hardwareLightingRestoreOnDisable: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_HARDWARE_LIGHTING_RESTORE_ON_DISABLE)),
  ),
  fallingEffectKind: FallingEffectKind.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_FALLING_EFFECT_KIND)),
  ),
  fallingEffectMatrixBaseFontSize: FallingEffectMatrixBaseFontSize.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_FALLING_EFFECT_MATRIX_BASE_FONT_SIZE)),
  ),
  fallingEffectColor: AmbientColor.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_COLOR)),
  ),
  fallingEffectMatrixColorMode: FallingEffectMatrixColorMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_FALLING_EFFECT_MATRIX_COLOR_MODE)),
  ),
  fallingEffectMatrixColorCycleSpeed: FallingEffectMatrixColorCycleSpeed.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_FALLING_EFFECT_MATRIX_COLOR_CYCLE_SPEED)),
  ),
  fallingEffectMatrixMotionMode: FallingEffectMatrixMotionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_FALLING_EFFECT_MATRIX_MOTION_MODE)),
  ),
  fallingEffectMatrixWalkStartFontSize: FallingEffectMatrixWalkFontSize.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_FALLING_EFFECT_MATRIX_WALK_START_FONT_SIZE)),
  ),
  fallingEffectMatrixWalkEndFontSize: FallingEffectMatrixWalkFontSize.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_FALLING_EFFECT_MATRIX_WALK_END_FONT_SIZE)),
  ),
  fallingEffectMatrixWalkLifecyclePercent: FallingEffectMatrixWalkLifecyclePercent.pipe(
    Schema.withDecodingDefault(
      Effect.succeed(DEFAULT_FALLING_EFFECT_MATRIX_WALK_LIFECYCLE_PERCENT),
    ),
  ),
  fallingEffectMatrixCenterWindIntensity: FallingEffectMatrixCenterWindIntensity.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_FALLING_EFFECT_MATRIX_CENTER_WIND_INTENSITY)),
  ),
  fallingEffectOpacity: AmbientOpacity.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_OPACITY)),
  ),
  fallingEffectSpeed: FallingEffectSpeed.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_FALLING_EFFECT_SPEED)),
  ),
  fallingEffectDensity: FallingEffectDensity.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_FALLING_EFFECT_DENSITY)),
  ),
  fallingEffectUsageReactive: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_FALLING_EFFECT_USAGE_REACTIVE)),
  ),
  fallingEffectJapaneseRatio: FallingEffectJapaneseRatio.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_FALLING_EFFECT_JAPANESE_RATIO)),
  ),
  fallingEffect2chEnriched: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_FALLING_EFFECT_2CH_ENRICHED)),
  ),
  fallingEffectLiveWorkVocabulary: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_FALLING_EFFECT_LIVE_WORK_VOCABULARY)),
  ),
  fallingEffectActivityLinks: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_FALLING_EFFECT_ACTIVITY_LINKS)),
  ),
  fallingEffectActivityLinkNetworkEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(
      Effect.succeed(DEFAULT_FALLING_EFFECT_ACTIVITY_LINK_NETWORK_ENABLED),
    ),
  ),
  fallingEffectActivityLinkDatabaseEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(
      Effect.succeed(DEFAULT_FALLING_EFFECT_ACTIVITY_LINK_DATABASE_ENABLED),
    ),
  ),
  fallingEffectActivityLinkBuildEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_FALLING_EFFECT_ACTIVITY_LINK_BUILD_ENABLED)),
  ),
  fallingEffectActivityLinkAgentEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_FALLING_EFFECT_ACTIVITY_LINK_AGENT_ENABLED)),
  ),
  fallingEffectActivityLinkWorkEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_FALLING_EFFECT_ACTIVITY_LINK_WORK_ENABLED)),
  ),
  fallingEffectActivityLinkColorMode: FallingEffectActivityLinkColorMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_FALLING_EFFECT_ACTIVITY_LINK_COLOR_MODE)),
  ),
  fallingEffectActivityLinkRetentionSeconds: FallingEffectActivityLinkRetentionSeconds.pipe(
    Schema.withDecodingDefault(
      Effect.succeed(DEFAULT_FALLING_EFFECT_ACTIVITY_LINK_RETENTION_SECONDS),
    ),
  ),
  ambientVideoEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_VIDEO_ENABLED)),
  ),
  ambientVideoSource: AmbientVideoSource.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_VIDEO_SOURCE)),
  ),
  ambientVideoLayoutMode: AmbientMediaLayoutMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_VIDEO_LAYOUT_MODE)),
  ),
  ambientVideoPresetPlacement: AmbientMediaPresetPlacement.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_VIDEO_PRESET_PLACEMENT)),
  ),
  ambientVideoPresetSize: AmbientMediaPresetSize.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_VIDEO_PRESET_SIZE)),
  ),
  ambientVideoPresentationMode: AmbientVideoPresentationMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_VIDEO_PRESENTATION_MODE)),
  ),
  ambientVideoGlowEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_VIDEO_GLOW_ENABLED)),
  ),
  ambientVideoGlowMode: AmbientVideoGlowMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_VIDEO_GLOW_MODE)),
  ),
  ambientVideoGlowColor: AmbientColor.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_COLOR)),
  ),
  ambientVideoGlowOpacity: AmbientOpacity.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_OPACITY)),
  ),
  ambientImageEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_IMAGE_ENABLED)),
  ),
  ambientImageAsset: Schema.NullOr(AmbientImageAsset).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_IMAGE_ASSET)),
  ),
  ambientImageCycleAssets: AmbientImageCycleAssets.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_IMAGE_CYCLE_ASSETS)),
  ),
  ambientImageCycleEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_IMAGE_CYCLE_ENABLED)),
  ),
  ambientImageCycleSeconds: AmbientImageCycleSeconds.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_IMAGE_CYCLE_SECONDS)),
  ),
  ambientImagePresentationMode: AmbientImagePresentationMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_IMAGE_PRESENTATION_MODE)),
  ),
  ambientImageLayoutMode: AmbientMediaLayoutMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_IMAGE_LAYOUT_MODE)),
  ),
  ambientImagePresetPlacement: AmbientMediaPresetPlacement.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_IMAGE_PRESET_PLACEMENT)),
  ),
  ambientImagePresetSize: AmbientMediaPresetSize.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_IMAGE_PRESET_SIZE)),
  ),
  ambientImageGlowEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_IMAGE_GLOW_ENABLED)),
  ),
  ambientImageGlowColor: AmbientColor.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_COLOR)),
  ),
  ambientImageGlowOpacity: AmbientOpacity.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIENT_OPACITY)),
  ),
  showSidebarSearch: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SHOW_SIDEBAR_SEARCH)),
  ),
  showSidebarMascot: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SHOW_SIDEBAR_MASCOT)),
  ),
  showSidebarAttribution: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SHOW_SIDEBAR_ATTRIBUTION)),
  ),
  showComposerThreadAutomationControls: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SHOW_COMPOSER_THREAD_AUTOMATION_CONTROLS)),
  ),
  promptSuggestionsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  brandWordmarkPrefix: TrimmedString.check(
    Schema.isMaxLength(MAX_BRAND_WORDMARK_PREFIX_LENGTH),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_BRAND_WORDMARK_PREFIX))),
  sidebarBrandImage: Schema.NullOr(SidebarBrandImageAsset).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_BRAND_IMAGE)),
  ),
  // Legacy migration input only. New upload flows store `sidebarBrandImage`
  // metadata while image bytes live in the authenticated server asset store.
  sidebarBrandImageDataUrl: TrimmedString.check(
    Schema.isMaxLength(MAX_SIDEBAR_BRAND_IMAGE_DATA_URL_LENGTH),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_BRAND_IMAGE_DATA_URL))),
  sidebarStarSpeed: SidebarStarSpeed.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_STAR_SPEED)),
  ),
  // A local presentation preference. It never changes provider execution or
  // claims that an agent is stalled; the UI labels silence as a warning.
  workflowObservatoryEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_WORKFLOW_OBSERVATORY_ENABLED)),
  ),
  workflowStallWarningSeconds: WorkflowStallWarningSeconds.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_WORKFLOW_STALL_WARNING_SECONDS)),
  ),
  providerUsageWidgetEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_USAGE_WIDGET_ENABLED)),
  ),
  providerUsagePollMinutes: ProviderUsagePollMinutes.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_USAGE_POLL_MINUTES)),
  ),
  modelPacingEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_MODEL_PACING_ENABLED)),
  ),
  modelPacingReservePercent: ModelPacingReservePercent.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_MODEL_PACING_RESERVE_PERCENT)),
  ),
  // Compatibility-only decode fields for profiles written before exact-thread
  // Auto Nudge authority moved into orchestration state. These values own no
  // thread and grant no execution authority; new clients must neither read nor
  // write them. Only a revision-checked `thread.auto-nudge.configure` command
  // may configure or arm one exact thread.
  autoNudgeMode: AutoNudgeMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AUTO_NUDGE_MODE)),
  ),
  autoNudgeBackgroundContinuation: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AUTO_NUDGE_BACKGROUND_CONTINUATION)),
  ),
  autoNudgeMaxRounds: AutoNudgeMaxRounds.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AUTO_NUDGE_MAX_ROUNDS)),
  ),
  ambianceEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIANCE_ENABLED)),
  ),
  ambianceEffect: AmbianceEffect.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIANCE_EFFECT)),
  ),
  ambianceIntensity: AmbianceIntensity.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIANCE_INTENSITY)),
  ),
  ambianceReactMode: AmbianceReactMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIANCE_REACT_MODE)),
  ),
  ambianceSurfaceSidebar: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIANCE_SURFACE_SIDEBAR)),
  ),
  ambianceSurfaceThread: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIANCE_SURFACE_THREAD)),
  ),
  ambianceSurfaceComposer: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIANCE_SURFACE_COMPOSER)),
  ),
  ambianceColor: TrimmedString.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIANCE_COLOR)),
  ),
  themeAccentColor: TrimmedString.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_THEME_ACCENT_COLOR)),
  ),
  appAccentColor: TrimmedString.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_APP_ACCENT_COLOR)),
  ),
  defaultEditor: DefaultEditorSelection.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_DEFAULT_EDITOR)),
  ),
  // Model favorites. Historically keyed by provider kind, now
  // widened to `ProviderInstanceId` so users can favorite a specific model
  // on a custom provider instance (e.g. "Codex Personal · gpt-5") without
  // the UI collapsing it into the same bucket as the default Codex. The
  // widening is backward-compatible by construction: prior provider-kind
  // strings satisfy the `ProviderInstanceId` slug schema, so previously
  // persisted favorites decode unchanged and continue to point at the
  // default instance for their kind (because `defaultInstanceIdForDriver(kind)`
  // uses the same slug). The field name is kept as `provider` for storage
  // stability; new call sites should treat the value as an instance id.
  favorites: Schema.Array(
    Schema.Struct({
      provider: ProviderInstanceId,
      model: TrimmedNonEmptyString,
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  providerModelPreferences: Schema.Record(
    ProviderInstanceId,
    Schema.Struct({
      hiddenModels: Schema.Array(Schema.String).pipe(
        Schema.withDecodingDefault(Effect.succeed([])),
      ),
      modelOrder: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  powerSaveBlockerMode: PowerSaveBlockerMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_POWER_SAVE_BLOCKER_MODE)),
  ),
  sidebarProjectGroupingMode: SidebarProjectGroupingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE)),
  ),
  sidebarProjectGroupingOverrides: Schema.Record(
    TrimmedNonEmptyString,
    SidebarProjectGroupingMode,
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  sidebarProjectSortOrder: SidebarProjectSortOrder.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_PROJECT_SORT_ORDER)),
  ),
  sidebarThreadSortOrder: SidebarThreadSortOrder.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_THREAD_SORT_ORDER)),
  ),
  sidebarThreadPreviewCount: SidebarThreadPreviewCount.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_THREAD_PREVIEW_COUNT)),
  ),
  timestampFormat: TimestampFormat.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TIMESTAMP_FORMAT)),
  ),
  chatCopyFormat: ChatCopyFormat.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_CHAT_COPY_FORMAT)),
  ),
  agentBrowserDisabledThreadIds: Schema.Array(ThreadId)
    .check(Schema.isMaxLength(10_000))
    .pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type ClientSettings = typeof ClientSettingsSchema.Type;

export const AMBIENT_CLIENT_SETTINGS_KEYS = [
  "hexagonsBackgroundEnabled",
  "hexagonsBackgroundPresetJson",
  "ambientBackgroundManuscriptOpacity",
  "ambientBackgroundSidebarOpacity",
  "fallingEffectsEnabled",
  "atmosphereConsoleEnabled",
  "fallingEffectsOverCinemaEnabled",
  "fallingEffectKind",
  "fallingEffectMatrixBaseFontSize",
  "fallingEffectColor",
  "fallingEffectMatrixColorMode",
  "fallingEffectMatrixColorCycleSpeed",
  "fallingEffectMatrixMotionMode",
  "fallingEffectMatrixWalkStartFontSize",
  "fallingEffectMatrixWalkEndFontSize",
  "fallingEffectMatrixWalkLifecyclePercent",
  "fallingEffectMatrixCenterWindIntensity",
  "fallingEffectOpacity",
  "fallingEffectSpeed",
  "fallingEffectDensity",
  "fallingEffectUsageReactive",
  "fallingEffectJapaneseRatio",
  "fallingEffect2chEnriched",
  "fallingEffectLiveWorkVocabulary",
  "fallingEffectActivityLinks",
  "fallingEffectActivityLinkNetworkEnabled",
  "fallingEffectActivityLinkDatabaseEnabled",
  "fallingEffectActivityLinkBuildEnabled",
  "fallingEffectActivityLinkAgentEnabled",
  "fallingEffectActivityLinkWorkEnabled",
  "fallingEffectActivityLinkColorMode",
  "fallingEffectActivityLinkRetentionSeconds",
  "ambientVideoEnabled",
  "ambientVideoSource",
  "ambientVideoLayoutMode",
  "ambientVideoPresetPlacement",
  "ambientVideoPresetSize",
  "ambientVideoPresentationMode",
  "ambientVideoGlowEnabled",
  "ambientVideoGlowMode",
  "ambientVideoGlowColor",
  "ambientVideoGlowOpacity",
  "ambientImageEnabled",
  "ambientImageAsset",
  "ambientImageCycleAssets",
  "ambientImageCycleEnabled",
  "ambientImageCycleSeconds",
  "ambientImagePresentationMode",
  "ambientImageLayoutMode",
  "ambientImagePresetPlacement",
  "ambientImagePresetSize",
  "ambientImageGlowEnabled",
  "ambientImageGlowColor",
  "ambientImageGlowOpacity",
] as const satisfies ReadonlyArray<keyof ClientSettings>;
export type AmbientClientSettings = Pick<
  ClientSettings,
  (typeof AMBIENT_CLIENT_SETTINGS_KEYS)[number]
>;

export const DEFAULT_AMBIENT_CLIENT_SETTINGS: AmbientClientSettings = {
  hexagonsBackgroundEnabled: DEFAULT_HEXAGONS_BACKGROUND_ENABLED,
  hexagonsBackgroundPresetJson: DEFAULT_HEXAGONS_BACKGROUND_PRESET_JSON,
  ambientBackgroundManuscriptOpacity: DEFAULT_AMBIENT_BACKGROUND_MANUSCRIPT_OPACITY,
  ambientBackgroundSidebarOpacity: DEFAULT_AMBIENT_BACKGROUND_SIDEBAR_OPACITY,
  fallingEffectsEnabled: DEFAULT_FALLING_EFFECTS_ENABLED,
  atmosphereConsoleEnabled: DEFAULT_ATMOSPHERE_CONSOLE_ENABLED,
  fallingEffectsOverCinemaEnabled: DEFAULT_FALLING_EFFECTS_OVER_CINEMA_ENABLED,
  fallingEffectKind: DEFAULT_FALLING_EFFECT_KIND,
  fallingEffectMatrixBaseFontSize: DEFAULT_FALLING_EFFECT_MATRIX_BASE_FONT_SIZE,
  fallingEffectColor: DEFAULT_AMBIENT_COLOR,
  fallingEffectMatrixColorMode: DEFAULT_FALLING_EFFECT_MATRIX_COLOR_MODE,
  fallingEffectMatrixColorCycleSpeed: DEFAULT_FALLING_EFFECT_MATRIX_COLOR_CYCLE_SPEED,
  fallingEffectMatrixMotionMode: DEFAULT_FALLING_EFFECT_MATRIX_MOTION_MODE,
  fallingEffectMatrixWalkStartFontSize: DEFAULT_FALLING_EFFECT_MATRIX_WALK_START_FONT_SIZE,
  fallingEffectMatrixWalkEndFontSize: DEFAULT_FALLING_EFFECT_MATRIX_WALK_END_FONT_SIZE,
  fallingEffectMatrixWalkLifecyclePercent: DEFAULT_FALLING_EFFECT_MATRIX_WALK_LIFECYCLE_PERCENT,
  fallingEffectMatrixCenterWindIntensity: DEFAULT_FALLING_EFFECT_MATRIX_CENTER_WIND_INTENSITY,
  fallingEffectOpacity: DEFAULT_AMBIENT_OPACITY,
  fallingEffectSpeed: DEFAULT_FALLING_EFFECT_SPEED,
  fallingEffectDensity: DEFAULT_FALLING_EFFECT_DENSITY,
  fallingEffectUsageReactive: DEFAULT_FALLING_EFFECT_USAGE_REACTIVE,
  fallingEffectJapaneseRatio: DEFAULT_FALLING_EFFECT_JAPANESE_RATIO,
  fallingEffect2chEnriched: DEFAULT_FALLING_EFFECT_2CH_ENRICHED,
  fallingEffectLiveWorkVocabulary: DEFAULT_FALLING_EFFECT_LIVE_WORK_VOCABULARY,
  fallingEffectActivityLinks: DEFAULT_FALLING_EFFECT_ACTIVITY_LINKS,
  fallingEffectActivityLinkNetworkEnabled: DEFAULT_FALLING_EFFECT_ACTIVITY_LINK_NETWORK_ENABLED,
  fallingEffectActivityLinkDatabaseEnabled: DEFAULT_FALLING_EFFECT_ACTIVITY_LINK_DATABASE_ENABLED,
  fallingEffectActivityLinkBuildEnabled: DEFAULT_FALLING_EFFECT_ACTIVITY_LINK_BUILD_ENABLED,
  fallingEffectActivityLinkAgentEnabled: DEFAULT_FALLING_EFFECT_ACTIVITY_LINK_AGENT_ENABLED,
  fallingEffectActivityLinkWorkEnabled: DEFAULT_FALLING_EFFECT_ACTIVITY_LINK_WORK_ENABLED,
  fallingEffectActivityLinkColorMode: DEFAULT_FALLING_EFFECT_ACTIVITY_LINK_COLOR_MODE,
  fallingEffectActivityLinkRetentionSeconds: DEFAULT_FALLING_EFFECT_ACTIVITY_LINK_RETENTION_SECONDS,
  ambientVideoEnabled: DEFAULT_AMBIENT_VIDEO_ENABLED,
  ambientVideoSource: DEFAULT_AMBIENT_VIDEO_SOURCE,
  ambientVideoLayoutMode: DEFAULT_AMBIENT_VIDEO_LAYOUT_MODE,
  ambientVideoPresetPlacement: DEFAULT_AMBIENT_VIDEO_PRESET_PLACEMENT,
  ambientVideoPresetSize: DEFAULT_AMBIENT_VIDEO_PRESET_SIZE,
  ambientVideoPresentationMode: DEFAULT_AMBIENT_VIDEO_PRESENTATION_MODE,
  ambientVideoGlowEnabled: DEFAULT_AMBIENT_VIDEO_GLOW_ENABLED,
  ambientVideoGlowMode: DEFAULT_AMBIENT_VIDEO_GLOW_MODE,
  ambientVideoGlowColor: DEFAULT_AMBIENT_COLOR,
  ambientVideoGlowOpacity: DEFAULT_AMBIENT_OPACITY,
  ambientImageEnabled: DEFAULT_AMBIENT_IMAGE_ENABLED,
  ambientImageAsset: DEFAULT_AMBIENT_IMAGE_ASSET,
  ambientImageCycleAssets: DEFAULT_AMBIENT_IMAGE_CYCLE_ASSETS,
  ambientImageCycleEnabled: DEFAULT_AMBIENT_IMAGE_CYCLE_ENABLED,
  ambientImageCycleSeconds: DEFAULT_AMBIENT_IMAGE_CYCLE_SECONDS,
  ambientImagePresentationMode: DEFAULT_AMBIENT_IMAGE_PRESENTATION_MODE,
  ambientImageLayoutMode: DEFAULT_AMBIENT_IMAGE_LAYOUT_MODE,
  ambientImagePresetPlacement: DEFAULT_AMBIENT_IMAGE_PRESET_PLACEMENT,
  ambientImagePresetSize: DEFAULT_AMBIENT_IMAGE_PRESET_SIZE,
  ambientImageGlowEnabled: DEFAULT_AMBIENT_IMAGE_GLOW_ENABLED,
  ambientImageGlowColor: DEFAULT_AMBIENT_COLOR,
  ambientImageGlowOpacity: DEFAULT_AMBIENT_OPACITY,
};

export const DEFAULT_CLIENT_SETTINGS: ClientSettings = Schema.decodeSync(ClientSettingsSchema)({});

export const CLUB_CODE_FIRST_RUN_AMBIENT_IMAGE_ASSET: AmbientImageAsset = Schema.decodeSync(
  AmbientImageAsset,
)({
  id: "sha256-8588e8b7fbd641dc21271be3c1f9d78a8b1449e44a0c9b951e3d3ad90f6d8f82.gif",
  url: "/api/ambient-media/image/sha256-8588e8b7fbd641dc21271be3c1f9d78a8b1449e44a0c9b951e3d3ad90f6d8f82.gif",
  mimeType: "image/gif",
  width: 1080,
  height: 1080,
  sizeBytes: 2_042_330,
});

/**
 * The branded first-run experience for a genuinely new Club Code profile.
 *
 * Keep this separate from `DEFAULT_CLIENT_SETTINGS`: schema decoding, malformed
 * persisted documents, and ambient recovery intentionally retain the
 * conservative defaults above. The server selects and persists this profile
 * only when `client-settings.json` does not exist.
 */
export const CLUB_CODE_FIRST_RUN_CLIENT_SETTINGS: ClientSettings = Schema.decodeSync(
  ClientSettingsSchema,
)({
  ...DEFAULT_CLIENT_SETTINGS,
  workflowObservatoryEnabled: true,
  providerUsagePollMinutes: 2,
  modelPacingReservePercent: 5,
});

export type ClientSettingsKey = keyof ClientSettings;

export const CLIENT_SETTINGS_KEYS = Object.keys(
  ClientSettingsSchema.fields,
) as ReadonlyArray<ClientSettingsKey>;

export const CLIENT_SETTINGS_CAPABILITY_DEPENDENT_KEYS = [
  "defaultEditor",
  "powerSaveBlockerMode",
] as const satisfies ReadonlyArray<ClientSettingsKey>;

const CLIENT_SETTINGS_CAPABILITY_DEPENDENT_KEY_SET = new Set<ClientSettingsKey>(
  CLIENT_SETTINGS_CAPABILITY_DEPENDENT_KEYS,
);

export function isClientSettingsKey(value: string): value is ClientSettingsKey {
  return CLIENT_SETTINGS_KEYS.includes(value as ClientSettingsKey);
}

export function isCapabilityDependentClientSettingsKey(
  value: ClientSettingsKey,
): value is (typeof CLIENT_SETTINGS_CAPABILITY_DEPENDENT_KEYS)[number] {
  return CLIENT_SETTINGS_CAPABILITY_DEPENDENT_KEY_SET.has(value);
}

export const CLIENT_SETTINGS_EXCLUDED_SECRET_STORES = [
  "auth-cookies",
  "bearer-sessions",
  "pairing-bootstrap-tokens",
  "provider-credentials",
  "provider-api-keys",
  "provider-environment-secrets",
  "tls-private-keys",
] as const;

export class ClientSettingsError extends Schema.TaggedErrorClass<ClientSettingsError>()(
  "ClientSettingsError",
  {
    settingsPath: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect),
  },
) {
  override get message(): string {
    return `Client settings error at ${this.settingsPath}: ${this.detail}`;
  }
}

// ── Server Settings (server-authoritative) ────────────────────

export const ThreadEnvMode = Schema.Literals(["local", "worktree"]);
export type ThreadEnvMode = typeof ThreadEnvMode.Type;

const makeBinaryPathSetting = (fallback: string) =>
  TrimmedString.pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transformOrFail({
        decode: (value) => Effect.succeed(value || fallback),
        encode: (value) => Effect.succeed(value),
      }),
    ),
    Schema.withDecodingDefault(Effect.succeed(fallback)),
  );

export const ProviderCliRuntimeSource = Schema.Literals(["system", "bundled"]);
export type ProviderCliRuntimeSource = typeof ProviderCliRuntimeSource.Type;

const ProviderCliRuntimeSourceOptions = [
  {
    value: "system",
    label: "System CLI",
    description: "Use the provider CLI from PATH or the configured binary path.",
  },
  {
    value: "bundled",
    label: "Bundled runtime",
    description: "Use Club Code's managed Windows runtime and provider install.",
  },
] as const;

const ProviderCliRuntimeSourceSetting = ProviderCliRuntimeSource.pipe(
  Schema.withDecodingDefault(Effect.succeed("system" as const)),
);

export type ProviderSettingsFormControl =
  | "text"
  | "password"
  | "textarea"
  | "switch"
  | "select"
  | "number";

export interface ProviderSettingsFormOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string | undefined;
}

export interface ProviderSettingsFormAnnotation {
  readonly control?: ProviderSettingsFormControl | undefined;
  readonly options?: ReadonlyArray<ProviderSettingsFormOption> | undefined;
  readonly placeholder?: string | undefined;
  readonly hidden?: boolean | undefined;
  readonly clearWhenEmpty?: "omit" | "persist" | undefined;
  // Step increment for `control: "number"` fields. Defaults to `1` in the
  // renderer when omitted.
  readonly step?: number | undefined;
  // Lower bound for `control: "number"` fields, enforced by the renderer's
  // validation and used as the input's `min` attribute. Omit for no lower
  // bound.
  readonly minimum?: number | undefined;
  // Whether `control: "number"` fields reject non-integer input. Defaults to
  // allowing fractional values when omitted.
  readonly integerOnly?: boolean | undefined;
}

export interface ProviderSettingsFormSchemaAnnotation {
  readonly order?: readonly string[] | undefined;
}

declare module "effect/Schema" {
  namespace Annotations {
    interface Annotations {
      readonly providerSettingsForm?: ProviderSettingsFormAnnotation | undefined;
      readonly providerSettingsFormSchema?: ProviderSettingsFormSchemaAnnotation | undefined;
    }
  }
}

export type ProviderSettingsOrder<Fields extends Schema.Struct.Fields> = readonly Extract<
  keyof Fields,
  string
>[];

export function makeProviderSettingsSchema<const Fields extends Schema.Struct.Fields>(
  fields: Fields,
  options?: {
    readonly order?: ProviderSettingsOrder<Fields> | undefined;
  },
): Schema.Struct<Fields> {
  return Schema.Struct(fields).pipe(
    Schema.annotate({
      providerSettingsFormSchema:
        options?.order === undefined ? undefined : { order: options.order },
    }),
  );
}

// Cafe supplies this as Codex app-server thread config because Codex 0.133.0's
// `gpt-5.5` model metadata advertises the context window while leaving
// `auto_compact_token_limit` unset. OpenAI's current public compaction guide
// uses a 200k threshold for Codex-style long-running Responses loops, and
// upstream Codex compact tests exercise 200k for the same automatic compaction
// path. That leaves practical headroom under the app-server's currently
// reported 272k input / 258.4k effective window while avoiding the premature
// compactions caused by Cafe's older 100k override. This constant lives in
// `contracts` (rather than `shared`, which depends on `contracts`) so the
// settings schema default and every runtime consumer share one source of
// truth; `@cafecode/shared/codexCompaction` re-exports it for existing callers.
export const CODEX_DEFAULT_AUTO_COMPACT_TOKEN_LIMIT = 200_000;
// Ultra caching keeps less historical context attached to each subsequent
// request. The user's explicit limit can still be lower; this is only a
// ceiling when the opt-in mode is enabled.
export const CODEX_ULTRA_CACHING_AUTO_COMPACT_TOKEN_LIMIT = 120_000;
export const DEFAULT_LM_STUDIO_BASE_URL = "http://127.0.0.1:1234/v1";
export const MAX_LM_STUDIO_BASE_URL_LENGTH = 512;

function isPrivateOrLoopbackIpv4(hostname: string): boolean {
  const octets = hostname.split(".").map((part) => Number(part));
  if (
    octets.length !== 4 ||
    octets.some(
      (octet, index) =>
        !Number.isInteger(octet) ||
        octet < 0 ||
        octet > 255 ||
        String(octet) !== hostname.split(".")[index],
    )
  ) {
    return false;
  }

  return (
    octets[0] === 10 ||
    octets[0] === 127 ||
    (octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31) ||
    (octets[0] === 192 && octets[1] === 168)
  );
}

function isPrivateOrLoopbackIpv6(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (normalized === "::1") return true;
  const firstSegment = normalized.split(":")[0] ?? "";
  const firstValue = Number.parseInt(firstSegment, 16);
  return Number.isFinite(firstValue) && firstValue >= 0xfc00 && firstValue <= 0xfdff;
}

function isKnownCloudMetadataHost(hostname: string): boolean {
  const normalized = hostname
    .replace(/^\[|\]$/gu, "")
    .replace(/\.$/u, "")
    .toLowerCase();
  return (
    normalized === "169.254.169.254" ||
    normalized === "100.100.100.200" ||
    normalized === "fd00:ec2::254" ||
    normalized === "metadata.google.internal"
  );
}

function isPrivateOrLoopbackLmStudioHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "localhost" ||
    isPrivateOrLoopbackIpv4(normalized) ||
    isPrivateOrLoopbackIpv6(normalized)
  );
}

/**
 * Validate an LM Studio OpenAI-compatible API root without performing DNS or
 * network I/O. Plain HTTP is intentionally limited to localhost or literal
 * loopback/RFC1918/ULA addresses because prompts and workspace context cross
 * this endpoint. Hostnames (including single-label and mDNS-style names) are
 * rejected over HTTP: a syntax-only check cannot prove their resolution stays
 * private, so accepting them would make the "private network" boundary
 * vulnerable to DNS rebinding. Hostnames remain available over HTTPS, where
 * normal certificate verification authenticates the selected endpoint. Known
 * cloud metadata endpoints are rejected for either protocol so HTTPS cannot
 * turn model discovery or status probes into a local SSRF primitive.
 */
export function validateLmStudioBaseUrl(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return "LM Studio server URL is required.";
  if (trimmed.length > MAX_LM_STUDIO_BASE_URL_LENGTH) {
    return `LM Studio server URL must be ${MAX_LM_STUDIO_BASE_URL_LENGTH} characters or fewer.`;
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return "Enter a complete http:// or https:// LM Studio server URL.";
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "LM Studio server URL must use http:// or https://.";
  }
  if (url.username.length > 0 || url.password.length > 0) {
    return "LM Studio server URL must not contain a username or password.";
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    return "LM Studio server URL must not contain a query string or fragment.";
  }
  if (isKnownCloudMetadataHost(url.hostname)) {
    return "LM Studio server URL must not target a cloud metadata service.";
  }
  if (url.protocol === "http:" && !isPrivateOrLoopbackLmStudioHost(url.hostname)) {
    return "Plain HTTP is allowed only for localhost or a literal private/loopback IP address. Use an IP address or HTTPS so DNS cannot redirect the endpoint.";
  }

  const pathname = url.pathname.replace(/\/+$/gu, "");
  if (pathname.length > 0 && !pathname.endsWith("/v1")) {
    return "LM Studio server URL must be its OpenAI-compatible API root ending in /v1.";
  }
  return null;
}

export function normalizeLmStudioBaseUrl(value: string): string {
  const validationError = validateLmStudioBaseUrl(value);
  if (validationError !== null) {
    throw new TypeError(validationError);
  }

  const url = new URL(value.trim());
  const pathname = url.pathname.replace(/\/+$/gu, "");
  url.pathname = pathname.length > 0 ? pathname : "/v1";
  return url.toString();
}

export const LmStudioBaseUrl = TrimmedNonEmptyString.check(
  Schema.isMaxLength(MAX_LM_STUDIO_BASE_URL_LENGTH),
  Schema.makeFilter((value) => validateLmStudioBaseUrl(value) ?? undefined),
);
export type LmStudioBaseUrl = typeof LmStudioBaseUrl.Type;

export const CodexAutoCompactTokenLimit = Schema.Int.check(Schema.isGreaterThan(0));
export type CodexAutoCompactTokenLimit = typeof CodexAutoCompactTokenLimit.Type;

export const CodexModelProvider = Schema.Literals([
  "openai",
  "gcp",
  "amazon-bedrock",
  "amazon-bedrock-runtime",
]);
export type CodexModelProvider = typeof CodexModelProvider.Type;

export const CodexSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("codex").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Codex binary used by this instance in System CLI mode.",
        providerSettingsForm: { placeholder: "codex", clearWhenEmpty: "omit" },
      }),
    ),
    runtimeSource: ProviderCliRuntimeSourceSetting.pipe(
      Schema.annotateKey({
        title: "Runtime",
        description: "Choose the Codex CLI runtime used by this instance.",
        providerSettingsForm: {
          control: "select",
          options: ProviderCliRuntimeSourceOptions,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    ossMode: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({
        title: "LM Studio mode",
        description:
          "Launch Codex with its LM Studio provider instead of the OpenAI cloud provider.",
        providerSettingsForm: { control: "switch" },
      }),
    ),
    modelProvider: CodexModelProvider.pipe(
      Schema.withDecodingDefault(Effect.succeed("openai" as const)),
      Schema.annotateKey({
        title: "Cloud provider",
        description:
          "Configure cloud access in Codex before you select Vertex AI or Bedrock. LM Studio mode takes precedence.",
        providerSettingsForm: {
          control: "select",
          options: [
            { value: "openai", label: "OpenAI / ChatGPT" },
            { value: "gcp", label: "Google Cloud Vertex AI" },
            { value: "amazon-bedrock", label: "Amazon Bedrock" },
            { value: "amazon-bedrock-runtime", label: "Amazon Bedrock Runtime" },
          ],
          clearWhenEmpty: "omit",
        },
      }),
    ),
    ossBaseUrl: LmStudioBaseUrl.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_LM_STUDIO_BASE_URL)),
      Schema.annotateKey({
        title: "LM Studio server URL",
        description:
          "OpenAI-compatible API root for LM Studio. Plain HTTP accepts localhost or literal private/LAN IP addresses; hostnames require HTTPS to prevent DNS redirection. Codex's built-in LM Studio provider cannot send LM Studio API tokens, so protect network access with a trusted private network, VPN, or firewall.",
        providerSettingsForm: {
          placeholder: DEFAULT_LM_STUDIO_BASE_URL,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "CODEX_HOME path",
        description: "Custom Codex home and config directory.",
        providerSettingsForm: {
          placeholder: "~/.codex",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    shadowHomePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Shadow home path",
        description:
          "Club Code Codex runtime home. Shares config/session files while keeping auth and runtime databases isolated.",
        providerSettingsForm: {
          placeholder: "~/.codex-cafecode/personal",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    autoCompactTokenLimit: CodexAutoCompactTokenLimit.pipe(
      Schema.withDecodingDefault(Effect.succeed(CODEX_DEFAULT_AUTO_COMPACT_TOKEN_LIMIT)),
      Schema.annotateKey({
        title: "Auto-compact token limit",
        description:
          "Controls when Codex automatically compacts Cafe-managed threads. Default is 200,000 tokens.",
        providerSettingsForm: {
          control: "number",
          step: 1_000,
          minimum: 1,
          integerOnly: true,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    ultraCaching: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({
        title: "Ultra caching",
        description:
          "Reduce carried context with an earlier structured compaction ceiling and a stable cache-friendly compaction prompt. Cache savings depend on the provider and are reported from real usage data.",
        providerSettingsForm: { control: "switch" },
      }),
    ),
    allowPaidUsage: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({
        title: "Allow paid usage",
        description:
          "Let this instance request Codex Fast and Ultra Fast speed tiers, which spend credits or extra allowance beyond the included plan. Off (default) keeps every send on the standard tier. Club Code cannot change account-level billing; manage credits in your ChatGPT account.",
        providerSettingsForm: { control: "switch" },
      }),
    ),
  },
  {
    order: [
      "runtimeSource",
      "binaryPath",
      "ossMode",
      "modelProvider",
      "ossBaseUrl",
      "homePath",
      "shadowHomePath",
      "autoCompactTokenLimit",
      "ultraCaching",
      "allowPaidUsage",
    ],
  },
);
export type CodexSettings = typeof CodexSettings.Type;

export const ClaudeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("claude").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Claude binary used by this instance in System CLI mode.",
        providerSettingsForm: { placeholder: "claude", clearWhenEmpty: "omit" },
      }),
    ),
    runtimeSource: ProviderCliRuntimeSourceSetting.pipe(
      Schema.annotateKey({
        title: "Runtime",
        description: "Choose the Claude CLI runtime used by this instance.",
        providerSettingsForm: {
          control: "select",
          options: ProviderCliRuntimeSourceOptions,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Claude HOME path",
        description:
          "Custom HOME used when running this Claude instance. Keeps .claude.json and .claude separate.",
        providerSettingsForm: { placeholder: "~", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    launchArgs: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description: "Additional CLI arguments passed on session start.",
        providerSettingsForm: {
          placeholder: "e.g. --chrome",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    ultraCaching: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({
        title: "Ultra caching",
        description:
          "Keep Claude's reusable system prefix stable across sessions and request concise, structured handoffs. Cache savings depend on Claude and are reported from real usage data.",
        providerSettingsForm: { control: "switch" },
      }),
    ),
    allowPaidUsage: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({
        title: "Allow paid usage",
        description:
          "Let this instance request Claude Fast mode, which bills extra usage outside the included subscription limits. Off (default) sends every turn at standard speed. Club Code cannot change account-level extra-usage settings; manage them in your Claude account.",
        providerSettingsForm: { control: "switch" },
      }),
    ),
  },
  {
    order: [
      "runtimeSource",
      "binaryPath",
      "homePath",
      "launchArgs",
      "ultraCaching",
      "allowPaidUsage",
    ],
  },
);
export type ClaudeSettings = typeof ClaudeSettings.Type;

export const OpenCodeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("opencode").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the OpenCode binary.",
        providerSettingsForm: { placeholder: "opencode", clearWhenEmpty: "omit" },
      }),
    ),
    serverUrl: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Server URL",
        description: "Leave blank to let Club Code start a loopback OpenCode server.",
        providerSettingsForm: {
          placeholder: "http://127.0.0.1:4096",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    serverPassword: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Server password",
        description: "Optional password for an external OpenCode server.",
        providerSettingsForm: {
          control: "password",
          placeholder: "Optional",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    serverPasswordRedacted: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "serverUrl", "serverPassword"],
  },
);
export type OpenCodeSettings = typeof OpenCodeSettings.Type;

export const AcpProviderSettings = makeProviderSettingsSchema({
  enabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
    Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
  ),
  binaryPath: TrimmedString.pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
    Schema.annotateKey({
      title: "CLI executable",
      description: "Enter the absolute path to the installed provider executable.",
    }),
  ),
  customModels: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
    Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
  ),
});
export type AcpProviderSettings = typeof AcpProviderSettings.Type;

export const GrokApiSettings = makeProviderSettingsSchema({
  model: TrimmedString.check(Schema.isPattern(/^(?:grok-[a-zA-Z0-9._-]{1,120})?$/u)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
    Schema.annotateKey({
      title: "xAI model ID",
      description: "Enter an exact model ID available to your xAI API account.",
    }),
  ),
  allowPaidUsage: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
    Schema.annotateKey({
      title: "Allow paid xAI API requests",
      description:
        "Send chat text to the external xAI API. xAI can charge your API account for each request.",
      providerSettingsForm: { control: "switch" },
    }),
  ),
});
export type GrokApiSettings = typeof GrokApiSettings.Type;

export const ObservabilitySettings = Schema.Struct({
  otlpTracesUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  otlpMetricsUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
});
export type ObservabilitySettings = typeof ObservabilitySettings.Type;

export const DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL = Duration.minutes(5);

export const ServerSettings = Schema.Struct({
  enableAssistantStreaming: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  automaticGitFetchInterval: Schema.DurationFromMillis.pipe(
    Schema.withDecodingDefault(
      Effect.succeed(Duration.toMillis(DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL)),
    ),
  ),
  defaultThreadEnvMode: ThreadEnvMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("local" as const satisfies ThreadEnvMode)),
  ),
  addProjectBaseDirectory: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  textGenerationModelSelection: ModelSelection.pipe(
    Schema.withDecodingDefault(
      Effect.succeed({
        instanceId: ProviderInstanceId.make("codex"),
        model: DEFAULT_GIT_TEXT_GENERATION_MODEL,
      }),
    ),
  ),

  // Legacy single-instance-per-driver settings. Continues to be the source
  // of truth until `providerInstances` (below) lands per-driver migration
  // shims and the server starts hydrating instances from it. Driver-specific
  // schemas live here for the duration of the migration; once each driver
  // owns its config in its own package, this struct shrinks to nothing and
  // is removed entirely.
  providers: Schema.Struct({
    codex: CodexSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    claudeAgent: ClaudeSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    opencode: OpenCodeSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  }).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  // New driver-agnostic instance map. Keyed by `ProviderInstanceId`; values
  // are `ProviderInstanceConfig` envelopes. The driver-specific config blob
  // is `Schema.Unknown` at this layer so envelopes with unknown drivers
  // (forks, downgrades, in-flight PR branches) round-trip without loss.
  // See providerInstance.ts for the forward/backward compatibility invariant.
  providerInstances: Schema.Record(ProviderInstanceId, ProviderInstanceConfig).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  // The provider instance new chats start on. `null` keeps the historical
  // behavior (sticky last-used selection, then the project default). The
  // referenced instance may be missing or disabled after settings churn;
  // consumers must treat that as unset rather than failing.
  defaultProviderInstanceId: Schema.NullOr(ProviderInstanceId).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  observability: ObservabilitySettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  usageStatsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type ServerSettings = typeof ServerSettings.Type;

export const DEFAULT_SERVER_SETTINGS: ServerSettings = Schema.decodeSync(ServerSettings)({});

export class ServerSettingsError extends Schema.TaggedErrorClass<ServerSettingsError>()(
  "ServerSettingsError",
  {
    settingsPath: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect),
  },
) {
  override get message(): string {
    return `Server settings error at ${this.settingsPath}: ${this.detail}`;
  }
}

// ── Unified type ─────────────────────────────────────────────────────

export type UnifiedSettings = ServerSettings & ClientSettings;
export const DEFAULT_UNIFIED_SETTINGS: UnifiedSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  ...DEFAULT_CLIENT_SETTINGS,
};

// ── Server Settings Patch (replace with a Schema.deepPartial if available) ──────────────────────────────────────────

const ModelSelectionPatch = Schema.Struct({
  instanceId: Schema.optionalKey(ProviderInstanceId),
  model: Schema.optionalKey(TrimmedNonEmptyString),
  options: Schema.optionalKey(ProviderOptionSelections),
});

const CodexSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  runtimeSource: Schema.optionalKey(ProviderCliRuntimeSource),
  ossMode: Schema.optionalKey(Schema.Boolean),
  modelProvider: Schema.optionalKey(CodexModelProvider),
  ossBaseUrl: Schema.optionalKey(LmStudioBaseUrl),
  homePath: Schema.optionalKey(TrimmedString),
  shadowHomePath: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
  autoCompactTokenLimit: Schema.optionalKey(CodexAutoCompactTokenLimit),
  ultraCaching: Schema.optionalKey(Schema.Boolean),
  allowPaidUsage: Schema.optionalKey(Schema.Boolean),
});

const ClaudeSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  runtimeSource: Schema.optionalKey(ProviderCliRuntimeSource),
  homePath: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
  launchArgs: Schema.optionalKey(TrimmedString),
  ultraCaching: Schema.optionalKey(Schema.Boolean),
  allowPaidUsage: Schema.optionalKey(Schema.Boolean),
});

const OpenCodeSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  serverUrl: Schema.optionalKey(TrimmedString),
  serverPassword: Schema.optionalKey(TrimmedString),
  serverPasswordRedacted: Schema.optionalKey(Schema.Boolean),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
});

export const ServerSettingsPatch = Schema.Struct({
  // Server settings
  enableAssistantStreaming: Schema.optionalKey(Schema.Boolean),
  automaticGitFetchInterval: Schema.optionalKey(Schema.DurationFromMillis),
  defaultThreadEnvMode: Schema.optionalKey(ThreadEnvMode),
  addProjectBaseDirectory: Schema.optionalKey(TrimmedString),
  textGenerationModelSelection: Schema.optionalKey(ModelSelectionPatch),
  observability: Schema.optionalKey(
    Schema.Struct({
      otlpTracesUrl: Schema.optionalKey(TrimmedString),
      otlpMetricsUrl: Schema.optionalKey(TrimmedString),
    }),
  ),
  providers: Schema.optionalKey(
    Schema.Struct({
      codex: Schema.optionalKey(CodexSettingsPatch),
      claudeAgent: Schema.optionalKey(ClaudeSettingsPatch),
      opencode: Schema.optionalKey(OpenCodeSettingsPatch),
    }),
  ),
  // Whole-map replacement for the new instance config. Patching individual
  // entries is intentionally out of scope: the map is small, and partial
  // patches risk leaving driver-specific config in a half-merged state.
  // The web UI sends a fully-formed map every time it edits this field.
  providerInstances: Schema.optionalKey(Schema.Record(ProviderInstanceId, ProviderInstanceConfig)),
  defaultProviderInstanceId: Schema.optionalKey(Schema.NullOr(ProviderInstanceId)),
  usageStatsEnabled: Schema.optionalKey(Schema.Boolean),
});
export type ServerSettingsPatch = typeof ServerSettingsPatch.Type;

export const ClientSettingsPatch = Schema.Struct({
  autoOpenPlanSidebar: Schema.optionalKey(Schema.Boolean),
  uiLanguage: Schema.optionalKey(UiLanguagePreference),
  onboardingCompleted: Schema.optionalKey(Schema.Boolean),
  dismissedFirstRunHints: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  notificationsEnabled: Schema.optionalKey(Schema.Boolean),
  completionAlertSoundEnabled: Schema.optionalKey(Schema.Boolean),
  completionAlertSpeechEnabled: Schema.optionalKey(Schema.Boolean),
  completionAlertSpeechChimeEnabled: Schema.optionalKey(Schema.Boolean),
  completionAlertLanguage: Schema.optionalKey(Schema.Literals(["en", "ja", "dual"])),
  completionAlertEnglishVoiceGender: Schema.optionalKey(Schema.Literals(["female", "male"])),
  completionAlertJapaneseVoiceGender: Schema.optionalKey(Schema.Literals(["female", "male"])),
  completionAlertDualStereoOrder: Schema.optionalKey(
    Schema.Literals(["ja-left-en-right", "en-left-ja-right"]),
  ),
  confirmThreadArchive: Schema.optionalKey(Schema.Boolean),
  confirmThreadDelete: Schema.optionalKey(Schema.Boolean),
  diffIgnoreWhitespace: Schema.optionalKey(Schema.Boolean),
  diffWordWrap: Schema.optionalKey(Schema.Boolean),
  continueBackgroundAnimations: Schema.optionalKey(Schema.Boolean),
  projectTelemetryHideUnavailableGraphs: Schema.optionalKey(Schema.Boolean),
  mobileOptimizedPresentation: Schema.optionalKey(Schema.Boolean),
  worldClockEnabled: Schema.optionalKey(Schema.Boolean),
  worldClockStyle: Schema.optionalKey(WorldClockStyle),
  worldClockLocationIds: Schema.optionalKey(WorldClockLocationIds),
  // See the ClientSettings field above: transport routing keeps this local.
  worldClockWeatherEnabled: Schema.optionalKey(Schema.Boolean),
  hexagonsBackgroundEnabled: Schema.optionalKey(Schema.Boolean),
  hexagonsBackgroundPresetJson: Schema.optionalKey(Schema.NullOr(HexagonsBackgroundPresetJson)),
  ambientBackgroundManuscriptOpacity: Schema.optionalKey(AmbientBackgroundSurfaceOpacity),
  ambientBackgroundSidebarOpacity: Schema.optionalKey(AmbientBackgroundSurfaceOpacity),
  fallingEffectsEnabled: Schema.optionalKey(Schema.Boolean),
  atmosphereConsoleEnabled: Schema.optionalKey(Schema.Boolean),
  fallingEffectsOverCinemaEnabled: Schema.optionalKey(Schema.Boolean),
  hardwareLightingSyncEnabled: Schema.optionalKey(Schema.Boolean),
  hardwareLightingControllerIds: Schema.optionalKey(HardwareLightingControllerIds),
  hardwareLightingBrightness: Schema.optionalKey(HardwareLightingBrightness),
  hardwareLightingRestoreOnDisable: Schema.optionalKey(Schema.Boolean),
  fallingEffectKind: Schema.optionalKey(FallingEffectKind),
  fallingEffectMatrixBaseFontSize: Schema.optionalKey(FallingEffectMatrixBaseFontSize),
  fallingEffectColor: Schema.optionalKey(AmbientColor),
  fallingEffectMatrixColorMode: Schema.optionalKey(FallingEffectMatrixColorMode),
  fallingEffectMatrixColorCycleSpeed: Schema.optionalKey(FallingEffectMatrixColorCycleSpeed),
  fallingEffectMatrixMotionMode: Schema.optionalKey(FallingEffectMatrixMotionMode),
  fallingEffectMatrixWalkStartFontSize: Schema.optionalKey(FallingEffectMatrixWalkFontSize),
  fallingEffectMatrixWalkEndFontSize: Schema.optionalKey(FallingEffectMatrixWalkFontSize),
  fallingEffectMatrixWalkLifecyclePercent: Schema.optionalKey(
    FallingEffectMatrixWalkLifecyclePercent,
  ),
  fallingEffectMatrixCenterWindIntensity: Schema.optionalKey(
    FallingEffectMatrixCenterWindIntensity,
  ),
  fallingEffectOpacity: Schema.optionalKey(AmbientOpacity),
  fallingEffectSpeed: Schema.optionalKey(FallingEffectSpeed),
  fallingEffectDensity: Schema.optionalKey(FallingEffectDensity),
  fallingEffectUsageReactive: Schema.optionalKey(Schema.Boolean),
  fallingEffectJapaneseRatio: Schema.optionalKey(FallingEffectJapaneseRatio),
  fallingEffect2chEnriched: Schema.optionalKey(Schema.Boolean),
  fallingEffectLiveWorkVocabulary: Schema.optionalKey(Schema.Boolean),
  fallingEffectActivityLinks: Schema.optionalKey(Schema.Boolean),
  fallingEffectActivityLinkNetworkEnabled: Schema.optionalKey(Schema.Boolean),
  fallingEffectActivityLinkDatabaseEnabled: Schema.optionalKey(Schema.Boolean),
  fallingEffectActivityLinkBuildEnabled: Schema.optionalKey(Schema.Boolean),
  fallingEffectActivityLinkAgentEnabled: Schema.optionalKey(Schema.Boolean),
  fallingEffectActivityLinkWorkEnabled: Schema.optionalKey(Schema.Boolean),
  fallingEffectActivityLinkColorMode: Schema.optionalKey(FallingEffectActivityLinkColorMode),
  fallingEffectActivityLinkRetentionSeconds: Schema.optionalKey(
    FallingEffectActivityLinkRetentionSeconds,
  ),
  ambientVideoEnabled: Schema.optionalKey(Schema.Boolean),
  ambientVideoSource: Schema.optionalKey(AmbientVideoSource),
  ambientVideoLayoutMode: Schema.optionalKey(AmbientMediaLayoutMode),
  ambientVideoPresetPlacement: Schema.optionalKey(AmbientMediaPresetPlacement),
  ambientVideoPresetSize: Schema.optionalKey(AmbientMediaPresetSize),
  ambientVideoPresentationMode: Schema.optionalKey(AmbientVideoPresentationMode),
  ambientVideoGlowEnabled: Schema.optionalKey(Schema.Boolean),
  ambientVideoGlowMode: Schema.optionalKey(AmbientVideoGlowMode),
  ambientVideoGlowColor: Schema.optionalKey(AmbientColor),
  ambientVideoGlowOpacity: Schema.optionalKey(AmbientOpacity),
  ambientImageEnabled: Schema.optionalKey(Schema.Boolean),
  ambientImageAsset: Schema.optionalKey(Schema.NullOr(AmbientImageAsset)),
  ambientImageCycleAssets: Schema.optionalKey(AmbientImageCycleAssets),
  ambientImageCycleEnabled: Schema.optionalKey(Schema.Boolean),
  ambientImageCycleSeconds: Schema.optionalKey(AmbientImageCycleSeconds),
  ambientImagePresentationMode: Schema.optionalKey(AmbientImagePresentationMode),
  ambientImageLayoutMode: Schema.optionalKey(AmbientMediaLayoutMode),
  ambientImagePresetPlacement: Schema.optionalKey(AmbientMediaPresetPlacement),
  ambientImagePresetSize: Schema.optionalKey(AmbientMediaPresetSize),
  ambientImageGlowEnabled: Schema.optionalKey(Schema.Boolean),
  ambientImageGlowColor: Schema.optionalKey(AmbientColor),
  ambientImageGlowOpacity: Schema.optionalKey(AmbientOpacity),
  showSidebarSearch: Schema.optionalKey(Schema.Boolean),
  showSidebarMascot: Schema.optionalKey(Schema.Boolean),
  showSidebarAttribution: Schema.optionalKey(Schema.Boolean),
  showComposerThreadAutomationControls: Schema.optionalKey(Schema.Boolean),
  promptSuggestionsEnabled: Schema.optionalKey(Schema.Boolean),
  brandWordmarkPrefix: Schema.optionalKey(
    TrimmedString.check(Schema.isMaxLength(MAX_BRAND_WORDMARK_PREFIX_LENGTH)),
  ),
  sidebarBrandImageDataUrl: Schema.optionalKey(
    TrimmedString.check(Schema.isMaxLength(MAX_SIDEBAR_BRAND_IMAGE_DATA_URL_LENGTH)),
  ),
  sidebarBrandImage: Schema.optionalKey(Schema.NullOr(SidebarBrandImageAsset)),
  sidebarStarSpeed: Schema.optionalKey(SidebarStarSpeed),
  workflowObservatoryEnabled: Schema.optionalKey(Schema.Boolean),
  workflowStallWarningSeconds: Schema.optionalKey(WorkflowStallWarningSeconds),
  providerUsageWidgetEnabled: Schema.optionalKey(Schema.Boolean),
  providerUsagePollMinutes: Schema.optionalKey(ProviderUsagePollMinutes),
  modelPacingEnabled: Schema.optionalKey(Schema.Boolean),
  modelPacingReservePercent: Schema.optionalKey(ModelPacingReservePercent),
  autoNudgeMode: Schema.optionalKey(AutoNudgeMode),
  autoNudgeBackgroundContinuation: Schema.optionalKey(Schema.Boolean),
  autoNudgeMaxRounds: Schema.optionalKey(AutoNudgeMaxRounds),
  ambianceEnabled: Schema.optionalKey(Schema.Boolean),
  ambianceEffect: Schema.optionalKey(AmbianceEffect),
  ambianceIntensity: Schema.optionalKey(AmbianceIntensity),
  ambianceReactMode: Schema.optionalKey(AmbianceReactMode),
  ambianceSurfaceSidebar: Schema.optionalKey(Schema.Boolean),
  ambianceSurfaceThread: Schema.optionalKey(Schema.Boolean),
  ambianceSurfaceComposer: Schema.optionalKey(Schema.Boolean),
  ambianceColor: Schema.optionalKey(TrimmedString),
  themeAccentColor: Schema.optionalKey(TrimmedString),
  appAccentColor: Schema.optionalKey(TrimmedString),
  defaultEditor: Schema.optionalKey(DefaultEditorSelection),
  favorites: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        provider: ProviderInstanceId,
        model: TrimmedNonEmptyString,
      }),
    ),
  ),
  providerModelPreferences: Schema.optionalKey(
    Schema.Record(
      ProviderInstanceId,
      Schema.Struct({
        hiddenModels: Schema.Array(Schema.String).pipe(
          Schema.withDecodingDefault(Effect.succeed([])),
        ),
        modelOrder: Schema.Array(Schema.String).pipe(
          Schema.withDecodingDefault(Effect.succeed([])),
        ),
      }),
    ),
  ),
  powerSaveBlockerMode: Schema.optionalKey(PowerSaveBlockerMode),
  sidebarProjectGroupingMode: Schema.optionalKey(SidebarProjectGroupingMode),
  sidebarProjectGroupingOverrides: Schema.optionalKey(
    Schema.Record(TrimmedNonEmptyString, SidebarProjectGroupingMode),
  ),
  sidebarProjectSortOrder: Schema.optionalKey(SidebarProjectSortOrder),
  sidebarThreadSortOrder: Schema.optionalKey(SidebarThreadSortOrder),
  sidebarThreadPreviewCount: Schema.optionalKey(SidebarThreadPreviewCount),
  timestampFormat: Schema.optionalKey(TimestampFormat),
  chatCopyFormat: Schema.optionalKey(ChatCopyFormat),
  agentBrowserDisabledThreadIds: Schema.optionalKey(
    Schema.Array(ThreadId).check(Schema.isMaxLength(10_000)),
  ),
});
export type ClientSettingsPatch = typeof ClientSettingsPatch.Type;
