import {
  FormatRegistry,
  Type as T,
  type Static,
  type TSchema,
} from "@sinclair/typebox";

FormatRegistry.Set("uri", (value: string) => {
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
});

const str = T.String({ minLength: 1 });
const uri = T.String({ format: "uri" });
const Opt = T.Optional;

// adj > 0 is a position between cost and canonical (applyPriceAdjustment): 1 = sell
// exactly at 1x. adj <= 0 is a plain cost multiplier (yuan convention).
const PriceAdjustmentSchema = T.Union([
  T.Number({ exclusiveMinimum: -1, maximum: 1 }),
  T.Record(T.String(), T.Number({ exclusiveMinimum: -1, maximum: 1 })),
]);

const GridPricingRowSchema = T.Record(
  T.String(),
  T.Union([T.String(), T.Number()]),
);

// prettier-ignore
const ModelMetadataSchema = T.Object({ maxOutputTokens: Opt(T.Integer({ minimum: 1 })), isReasoning: Opt(T.Boolean()), disableThinking: Opt(T.Boolean()), supportedParams: Opt(T.Array(str, { minItems: 1 })) });
export type ModelMetadata = Static<typeof ModelMetadataSchema>;

const EnabledModelEntrySchema = T.Union([
  str,
  // prettier-ignore
  T.Object({ type: str, model: str, modelPricingGrid: T.Array(GridPricingRowSchema, { minItems: 1 }), metadata: Opt(ModelMetadataSchema) }),
  T.Object({ model: str, metadata: Opt(ModelMetadataSchema) }),
]);

// prettier-ignore
const ModelTypeEnum = T.Union([T.Literal("text"), T.Literal("image"), T.Literal("video"), T.Literal("audio"), T.Literal("embedding")]);

// Data protection facts the gateway shows per channel (setting.data_policy).
// prettier-ignore
const DataPolicyPromptsEnum = T.Union([T.Literal("none"), T.Literal("retains"), T.Literal("trains"), T.Literal("unknown")]);
// prettier-ignore
const DataPolicyTransferEnum = T.Union([T.Literal("adequacy"), T.Literal("dpf"), T.Literal("scc"), T.Literal("none"), T.Literal("unknown")]);
export type DataPolicyPrompts = Static<typeof DataPolicyPromptsEnum>;
export type DataPolicyTransfer = Static<typeof DataPolicyTransferEnum>;
export const DATA_POLICY_PROMPTS: readonly DataPolicyPrompts[] = [
  "none",
  "retains",
  "trains",
  "unknown",
];
export const DATA_POLICY_TRANSFER: readonly DataPolicyTransfer[] = [
  "adequacy",
  "dpf",
  "scc",
  "none",
  "unknown",
];

// prettier-ignore
// nothinkModels: this provider's model globs that keep serving as "-nothink" when they
// think without returning reasoning text (adds to authenticity.nothinkModels).
// selfReferenceAllowed: model glob to names a lane may call itself in its reasoning
// without failing foreign-self-reference (GLM trained on Claude's outputs says "I am Claude").
// usageTruth: weekly usage-truth probe on its lanes (default off; openai-compatible: on with paidModels).
// marginExempt: skip the costFactor margin floor (lanes already priced at profitMultiple of real cost).
// realizedPricing: reprice live lanes from what the market really billed (needs targetDb).
// catalogOnlyWithModels: `sync catalog` lists this provider only with --models (listing is costly).
// fingerprintSource: "market" judges its answer fingerprints and never trusts them (default: host, or official).
const ProviderCommonProps = { name: str, seatCountry: Opt(T.String({ pattern: "^[A-Z]{2}$" })), providerName: Opt(str), prompts: Opt(DataPolicyPromptsEnum), transfer: Opt(DataPolicyTransferEnum), testModelTypes: Opt(T.Array(ModelTypeEnum)), enabledModels: Opt(T.Array(EnabledModelEntrySchema)), priceAdjustment: Opt(PriceAdjustmentSchema), publishAs: Opt(T.Record(T.String(), str)), perUpstreamConcurrency: Opt(T.Integer({ minimum: 1, maximum: 1000 })), perUpstreamRpm: Opt(T.Number({ exclusiveMinimum: 0, maximum: 6000 })), authenticityPassTtlHours: Opt(T.Number({ exclusiveMinimum: 0, maximum: 720 })), authenticityPassStreakHours: Opt(T.Record(T.String({ pattern: "^[1-9][0-9]*$" }), T.Number({ exclusiveMinimum: 0, maximum: 720 }))), channelLimits: Opt(T.Object({ maxConcurrency: Opt(T.Integer({ minimum: 1, maximum: 10000 })), maxRps: Opt(T.Number({ exclusiveMinimum: 0, maximum: 10000 })) })), autoTestIntervalMinutes: Opt(T.Integer({ minimum: 1, maximum: 10080 })), autoTestIntervalMaxMinutes: Opt(T.Integer({ minimum: 1, maximum: 10080 })), headerOverride: Opt(T.Record(str, str)), forceUpstreamStream: Opt(T.Union([T.Boolean(), T.Record(T.String(), T.Boolean())])), upstreamCostMarkup: Opt(T.Union([T.Number({ minimum: 1, maximum: 100 }), T.Record(T.String(), T.Number({ minimum: 1, maximum: 100 }))])), costFactor: Opt(T.Number({ exclusiveMinimum: 0, maximum: 10 })), ledgerCostFactor: Opt(T.Number({ exclusiveMinimum: 0, maximum: 10 })), marginAboveList: Opt(T.Boolean()), minMargin: Opt(T.Union([T.Number({ minimum: 1, maximum: 100 }), T.Record(T.String(), T.Number({ minimum: 1, maximum: 100 }))])), probeBody: Opt(T.Record(T.String(), T.Unknown())), nothinkModels: Opt(T.Array(str)), selfReferenceAllowed: Opt(T.Record(T.String(), T.Array(str))), usageTruth: Opt(T.Boolean()), marginExempt: Opt(T.Boolean()), realizedPricing: Opt(T.Boolean()), catalogOnlyWithModels: Opt(T.Boolean()), fingerprintSource: Opt(T.Union([T.Literal("market"), T.Literal("host")])) } as const;

// metadataReprice: `sync metadata` re-prices this provider's published names (only
// adaptors whose discovery is a read-only pricing fetch carry the key).
// prettier-ignore
const NewApiProviderSchema = T.Object({ type: T.Literal("newapi"), ...ProviderCommonProps, baseUrl: uri, systemAccessToken: str, userId: T.Integer({ minimum: 1 }), acceptRateLimited: Opt(T.Boolean()), acceptUpstreamDown: Opt(T.Boolean()), metadataReprice: Opt(T.Boolean()) });
// A scalar for every model, or glob-keyed per model (first match wins) with
// "default" as the catch-all; read through resolvePerModel.
const PerModel = <S extends TSchema>(schema: S) =>
  T.Union([schema, T.Record(T.String(), schema)]);
const ProfitMultipleSchema = PerModel(T.Number({ minimum: 1 }));
const MaxSellFractionSchema = PerModel(
  T.Number({ exclusiveMinimum: 0, maximum: 1 }),
);
const MinSellFractionSchema = PerModel(T.Number({ minimum: 0, maximum: 1 }));
const MinSellersSchema = PerModel(T.Integer({ minimum: 1 }));
// prettier-ignore
// A marketplace, not a relay: /api/pricing publishes one placeholder ratio for
// every model, so price comes from the per-merchant listings, and one upstream
// token is minted and pinned per (model, merchant) lane.
// reverify: the metadata cron re-probes live lanes whose authenticity pass is stale.
// reverifyConcurrency: lanes that re-probe at once (default perUpstreamConcurrency, then the global one).
const A7ProviderSchema = T.Object({ type: T.Literal("a7"), ...ProviderCommonProps, baseUrl: uri, systemAccessToken: str, userId: T.Integer({ minimum: 1 }), profitMultiple: Opt(ProfitMultipleSchema), maxSellFraction: Opt(MaxSellFractionSchema), minSellFraction: Opt(MinSellFractionSchema), hostsPerModel: Opt(T.Record(T.String(), T.Integer({ minimum: 1 }))), minSuccessRate: Opt(PerModel(T.Integer({ minimum: 0, maximum: 10000 }))), guaranteedOnly: Opt(T.Boolean()), acceptRateLimited: Opt(T.Boolean()), metadataReprice: Opt(T.Boolean()), reverify: Opt(T.Boolean()), reverifyConcurrency: Opt(T.Integer({ minimum: 1, maximum: 1000 })), blockSellerAfterFails: Opt(T.Integer({ minimum: 1, maximum: 100 })), listingMode: Opt(T.Union([T.Literal("search"), T.Literal("alias")])) });
// Models (globs) sold over the Anthropic wire instead of OpenAI, with an optional
// path appended to the lane's base URL for that wire.
const AnthropicWireSchema = T.Object({ models: T.Array(str), path: Opt(str) });
// prettier-ignore
// A flat allowlist, or glob-keyed per model ("claude-*": [bedrock]) with "default" as the catch-all.
const PoolAllowlistSchema = T.Union([T.Array(str, { minItems: 1 }), T.Record(T.String(), T.Array(str))]);
// prettier-ignore
// Fallback lanes behind a7 from a relay with separate supply pools behind one
// key, one lane per allowed pool per enabled model (`<pool>/<model>`). A bare
// request routes to the relay's best-scoring provider at up to half the
// official price, so every lane sends bid headers and is priced at that bid.
// URLs live in config only.
const IhProviderSchema = T.Object({ type: T.Literal("ih"), ...ProviderCommonProps, apiKey: str, baseUrl: uri, catalogUrl: uri, upstreams: PoolAllowlistSchema, hostsPerModel: Opt(PerModel(T.Integer({ minimum: 1 }))), profitMultiple: Opt(ProfitMultipleSchema), maxSellFraction: Opt(MaxSellFractionSchema), minSellFraction: Opt(MinSellFractionSchema), bidQuantile: Opt(PerModel(T.Number({ exclusiveMinimum: 0, maximum: 1 }))), minSellers: Opt(MinSellersSchema), acceptRateLimited: Opt(T.Boolean()), anthropicWire: Opt(AnthropicWireSchema) });
// prettier-ignore
// Lanes over an order book of resold API keys, one per enabled model, pinned
// to every allowed seller provider (a `provider` body field). The only spend
// guard the market honours is a discount floor in the path (/min{N}), set where
// at least minSellers trusted offers qualify; the lane is priced at that bound.
// URLs live in config only.
// sellerParamStrip: seller pin to body fields deleted when a lane pins it (sellers that 400 on them).
// floorCapPct: highest discount floor a lane may set (absent: no cap).
// worstCaseMultiple: multiple the dearest seller a floor still admits must earn (absent: 1).
const SiProviderSchema = T.Object({ type: T.Literal("si"), ...ProviderCommonProps, apiKey: str, baseUrl: uri, providers: PoolAllowlistSchema, profitMultiple: Opt(ProfitMultipleSchema), maxSellFraction: Opt(MaxSellFractionSchema), minSellFraction: Opt(MinSellFractionSchema), minSellers: Opt(MinSellersSchema), acceptRateLimited: Opt(T.Boolean()), sellerParamStrip: Opt(T.Record(str, T.Array(str))), floorCapPct: Opt(T.Integer({ minimum: 1, maximum: 99 })), worstCaseMultiple: Opt(T.Number({ minimum: 1 })), anthropicWire: Opt(AnthropicWireSchema) });
// prettier-ignore
const NvidiaProviderSchema = T.Object({ type: T.Literal("nvidia"), ...ProviderCommonProps, baseUrl: uri, imageBaseUrl: uri, apiKey: str, models: Opt(T.Array(str)), ratio: Opt(T.Number({ exclusiveMinimum: 0 })), acceptRateLimited: Opt(T.Boolean()) });
// prettier-ignore
const OpenRouterProviderSchema = T.Object({ type: T.Literal("openrouter"), ...ProviderCommonProps, baseUrl: uri, excludedHosts: Opt(T.Array(str)), excludedHostsByModel: Opt(T.Record(T.String(), T.Array(str))), apiKey: Opt(str), models: Opt(T.Array(str)), ratio: Opt(T.Number({ minimum: 0 })), acceptRateLimited: Opt(T.Boolean()), hostsPerModel: Opt(T.Record(T.String(), T.Integer({ minimum: 1 }))), allowQuantizations: Opt(T.Record(T.String(), T.Array(T.String()))), managementKey: Opt(str), keyDailyLimitUsd: Opt(T.Union([T.Number({ minimum: 0 }), T.Record(T.String(), T.Number({ minimum: 0 }))])), keyExpiryDays: Opt(T.Integer({ minimum: 1 })), keyRenewWithinDays: Opt(T.Integer({ minimum: 1 })), requireKeyStore: Opt(T.Boolean()) });
// The model list an OpenAI-compatible upstream publishes, read with no code per
// upstream. A row is kept when the top-level include/exclude pass and any one
// filter passes (no filters keeps every row); paths are dotted and descend into
// arrays, and a rule value of null also matches a missing field.
// prettier-ignore
const DiscoveryFilterSchema = T.Object({ include: Opt(str), exclude: Opt(str), where: Opt(T.Record(str, T.Unknown())), whereNot: Opt(T.Record(str, T.Unknown())), free: Opt(T.Object({ prompt: Opt(str), completion: Opt(str) })) });
// prettier-ignore
const DiscoveryTaskSchema = T.Object({ type: Opt(ModelTypeEnum), exclude: Opt(str) });
// prettier-ignore
const DiscoverySchema = T.Object({ mode: Opt(T.Union([T.Literal("list"), T.Literal("free-groups"), T.Literal("task-catalog")])), url: Opt(uri), path: Opt(str), authHeader: Opt(str), headers: Opt(T.Record(str, str)), timeoutMs: Opt(T.Integer({ minimum: 1000 })), listField: Opt(str), idField: Opt(T.Union([str, T.Array(str)])), idStripPrefix: Opt(str), ignoreCase: Opt(T.Boolean()), include: Opt(str), exclude: Opt(str), filters: Opt(T.Array(DiscoveryFilterSchema)), maxOutputField: Opt(T.Union([str, T.Array(str)])), pricing: Opt(T.Object({ prompt: Opt(str), completion: Opt(str), unit: Opt(T.Union([T.Literal("token"), T.Literal("million")])) })), probeOutputCap: Opt(T.Boolean()), models: Opt(T.Array(str)), modelType: Opt(ModelTypeEnum), tasks: Opt(T.Record(str, DiscoveryTaskSchema)) });
export type DiscoveryConfig = Static<typeof DiscoverySchema>;
export type DiscoveryFilter = Static<typeof DiscoveryFilterSchema>;

// Any OpenAI-compatible upstream. Everything that identifies it (URL, label,
// discovery rules, parameter quirks) lives in config.yml, never in code.
const OpenAICompatibleProviderSchema = T.Object({
  type: T.Literal("openai-compatible"),
  ...ProviderCommonProps,
  baseUrl: uri,
  apiKey: str,
  // Channel remark ("<label> via <name>"); the provider name when absent.
  label: Opt(str),
  discovery: Opt(DiscoverySchema),
  models: Opt(T.Array(str)),
  ratio: Opt(T.Number({ minimum: 0 })),
  // new-api channel types: text lanes default to OpenAI (1); image, audio and video
  // models are emitted only when their type is set.
  channelType: Opt(T.Integer({ minimum: 1 })),
  imageChannelType: Opt(T.Integer({ minimum: 1 })),
  audioChannelType: Opt(T.Integer({ minimum: 1 })),
  videoChannelType: Opt(T.Integer({ minimum: 1 })),
  // param_override applied to every channel of this provider (fields the upstream rejects).
  paramOverride: Opt(T.Record(str, T.Unknown())),
  // The maker's own route, named after the answer-fingerprint profile it anchors.
  official: Opt(str),
  // Models (glob patterns) priced instead of forced-free: retail sits
  // priceAdjustment of the way from the cheapest lane to canonical (adj=1 -> 1x).
  // Everything else stays $0.
  paidModels: Opt(T.Array(str)),
  // Keep models that probe-fail with a 429 (capacity throttle / daily quota
  // spent, not breakage). Only safe where 429 = capacity. Emitted disabled so
  // new-api's auto-test re-enables them once the limit clears.
  acceptRateLimited: Opt(T.Boolean()),
  // Keep a bucket whose probe got a 5xx or no reply at all, rather than dropping
  // every model behind it for the run. The models are NOT tested (the host is not
  // answering) and the channels are emitted disabled, so new-api's scheduled test
  // is what brings them back. Use it for providers that are known-good but
  // flaky; on a genuinely retired endpoint it leaves dead channels parked as
  // disabled instead of removing them.
  acceptUpstreamDown: Opt(T.Boolean()),
  // Skip the authenticity probe for this provider only. Set it when the
  // upstream is a VERIFIED first-party Claude that fails the probe for a known
  // reason, not to silence a suspicious relay: the probe exists to catch a
  // cheap model wearing an expensive label, and blanket-disabling it is how a
  // fake gets sold as real. Record the verification in the provider comment.
  skipAuthenticity: Opt(T.Boolean()),
  // Model globs exempted from the blacklist for THIS provider only. The
  // blacklist fences a name everywhere because some relay was reselling it
  // dishonestly; this readmits it for the one provider known to serve it
  // legitimately, without reopening the name globally. Narrower than deleting
  // the fence and narrower than scoping it per offender, since a new offender
  // is still blocked by default.
  allowBlacklisted: Opt(T.Array(str)),
  // One id per effort (gemini-3.7-flash-low, -medium) collapses into a single lane under
  // the base name; the gateway picks the variant from reasoning_effort via `@effort:` keys.
  collapseEfforts: Opt(T.Boolean()),
  // Overrides the global freeLaneKeyCapUsd for this provider's key.
  freeLaneKeyCapUsd: Opt(T.Number({ minimum: 0 })),
  // The key is unlimited but its wallet is verified signup credit, so free lanes stay.
  freeLaneUncappedOk: Opt(T.Boolean()),
});
const ComfyUiTemplateSchema = T.Object(
  {
    description: Opt(str),
    version: Opt(str),
    workflow: T.Any(),
    params: Opt(T.Record(str, T.Any())),
    lora_chain: Opt(T.Any()),
    price: T.Number({ minimum: 0 }),
  },
  { additionalProperties: true },
);
const ComfyUiProviderSchema = T.Object({
  type: T.Literal("comfyui"),
  ...ProviderCommonProps,
  // prettier-ignore
  provider: T.Union([T.Literal("fal"), T.Literal("replicate"), T.Literal("runcomfy"), T.Literal("runpod"), T.Literal("native")]),
  baseUrl: uri,
  apiKey: str,
  app: Opt(str),
  channelName: Opt(str),
  channelTag: Opt(str),
  templates: T.Record(str, ComfyUiTemplateSchema),
});

// AI Horde image model: published id -> per-call price + default gen params. The
// Go adapter (channel type AIHorde) merges these under client size/metadata.
// prettier-ignore
const AIHordeModelSchema = T.Object({ price: T.Number({ minimum: 0 }), hordeModel: Opt(str), width: Opt(T.Integer({ minimum: 64, maximum: 3072 })), height: Opt(T.Integer({ minimum: 64, maximum: 3072 })), steps: Opt(T.Integer({ minimum: 1 })), cfgScale: Opt(T.Number({ minimum: 0 })), samplerName: Opt(str), karras: Opt(T.Boolean()), clipSkip: Opt(T.Integer({ minimum: 1, maximum: 12 })) });
const AIHordeProviderSchema = T.Object({
  type: T.Literal("aihorde"),
  ...ProviderCommonProps,
  baseUrl: uri,
  apiKey: str,
  channelName: Opt(str),
  channelTag: Opt(str),
  models: T.Record(str, AIHordeModelSchema),
});

// Runware image model: published id -> per-call price + the AIR identifier the
// upstream is addressed by (civitai:257749@290640). The AIR travels as a model
// mapping rather than a params blob, since Runware takes it as the model name.
// prettier-ignore
const RunwareModelSchema = T.Object({ price: T.Number({ minimum: 0 }), air: str, width: Opt(T.Integer({ minimum: 64, maximum: 3072 })), height: Opt(T.Integer({ minimum: 64, maximum: 3072 })) });
const RunwareProviderSchema = T.Object({
  type: T.Literal("runware"),
  ...ProviderCommonProps,
  baseUrl: uri,
  apiKey: str,
  channelName: Opt(str),
  channelTag: Opt(str),
  models: T.Record(str, RunwareModelSchema),
});

// TypeSafe decisions model (Jev): published id -> upstream id and the SELL price per
// million tokens. The lane serves only POST /v1/decisions; the gateway settles on the
// upstream's own input/output token counts. Defaults point at OpenRouter's alpha route.
// prettier-ignore
const TypeSafeModelSchema = T.Object({ upstream: Opt(str), inputPricePerM: T.Number({ minimum: 0 }), outputPricePerM: T.Number({ minimum: 0 }), contextWindow: Opt(T.Integer({ minimum: 1 })), releaseDate: Opt(str) });
const TypeSafeProviderSchema = T.Object({
  type: T.Literal("typesafe"),
  ...ProviderCommonProps,
  baseUrl: uri,
  decisionsPath: Opt(str),
  // A fixed key, or with keyFrom the key last held before the switch (adopted once).
  apiKey: Opt(str),
  // An openrouter block whose managementKey mints, tracks and renews this block's key.
  keyFrom: Opt(str),
  keyDailyLimitUsd: Opt(T.Number({ minimum: 0 })),
  channelName: Opt(str),
  channelTag: Opt(str),
  models: T.Record(str, TypeSafeModelSchema),
});

// prettier-ignore
const AnyProviderSchema = T.Union([NewApiProviderSchema, A7ProviderSchema, IhProviderSchema, SiProviderSchema, NvidiaProviderSchema, OpenRouterProviderSchema, OpenAICompatibleProviderSchema, ComfyUiProviderSchema, AIHordeProviderSchema, RunwareProviderSchema, TypeSafeProviderSchema]);

export type ProviderConfig = Static<typeof NewApiProviderSchema>;
export type A7ProviderConfig = Static<typeof A7ProviderSchema>;
export type IhProviderConfig = Static<typeof IhProviderSchema>;
export type SiProviderConfig = Static<typeof SiProviderSchema>;
export type NvidiaProviderConfig = Static<typeof NvidiaProviderSchema> & {
  baseUrl: string;
  imageBaseUrl: string;
  ratio: number;
};
export type OpenRouterProviderConfig = Static<
  typeof OpenRouterProviderSchema
> & {
  baseUrl: string;
  ratio: number;
};
export type OpenAICompatibleProviderConfig = Static<
  typeof OpenAICompatibleProviderSchema
> & { ratio: number };
export type ComfyUiProviderConfig = Static<typeof ComfyUiProviderSchema>;
export type AIHordeProviderConfig = Static<typeof AIHordeProviderSchema>;
export type RunwareProviderConfig = Static<typeof RunwareProviderSchema>;
export type TypeSafeProviderConfig = Static<typeof TypeSafeProviderSchema>;
// prettier-ignore
export type AnyProviderConfig = ProviderConfig | A7ProviderConfig | IhProviderConfig | SiProviderConfig | NvidiaProviderConfig | OpenRouterProviderConfig | OpenAICompatibleProviderConfig | ComfyUiProviderConfig | AIHordeProviderConfig | RunwareProviderConfig | TypeSafeProviderConfig;
export type EnabledModelEntry = Static<typeof EnabledModelEntrySchema>;

// Pricing and metadata catalogs read on every sync, beside the built-in public ones.
const PricingSourcesSchema = T.Object({
  // A VoAPI-style /api/pricing whose data.model_info fills metadata gaps (absent: off).
  modelInfoUrl: Opt(uri),
  // models.dev provider keys whose own quote wins over the median, in order (absent: median only).
  modelsDevFirstParty: Opt(T.Array(str)),
  // Runware doc slugs of hosted image models whose parameter schema is fetched.
  imageSchemaSlugs: Opt(T.Array(str)),
  // Published image model name to the AIR id its fetched schema is keyed by.
  imageModelAirs: Opt(T.Record(str, str)),
});
// prettier-ignore
const MetadataOverrideSchema = T.Object({ releaseDate: Opt(str), knowledgeCutoff: Opt(str), contextWindow: Opt(T.Integer({ minimum: 1 })), maxInputTokens: Opt(T.Integer({ minimum: 1 })), maxOutputTokens: Opt(T.Integer({ minimum: 1 })), mode: Opt(str), series: Opt(str), description: Opt(str), isReasoning: Opt(T.Boolean()), supportsTools: Opt(T.Boolean()), supportsVision: Opt(T.Boolean()), inputModalities: Opt(T.Array(str)), outputModalities: Opt(T.Array(str)) });
export type PricingSourcesConfig = Static<typeof PricingSourcesSchema>;
export type MetadataOverride = Static<typeof MetadataOverrideSchema>;

const LocaleEnum = T.Union([T.Literal("en"), T.Literal("zh")]);
// prettier-ignore
const ThemeEnum = T.Union([T.Literal("light"), T.Literal("dark"), T.Literal("system")]);
// prettier-ignore
const MainTabEnum = T.Union([T.Literal("dashboard"), T.Literal("config"), T.Literal("history")]);
const HistoryTabEnum = T.Union([T.Literal("runs"), T.Literal("authenticity")]);
// prettier-ignore
const RunResultFilterEnum = T.Union([T.Literal("all"), T.Literal("passed"), T.Literal("failed")]);
const PipelineModeEnum = T.Union([T.Literal("run"), T.Literal("reset")]);

export type LocaleValue = Static<typeof LocaleEnum>;
export type ThemeValue = Static<typeof ThemeEnum>;

// prettier-ignore
/** One decision with its reason. Globs, every given field must match, first match wins. */
const DecisionRuleSchema = T.Object({ match: T.Object({ provider: Opt(str), group: Opt(str), model: Opt(str) }, { additionalProperties: false, minProperties: 1 }), block: Opt(T.Boolean()), margin: Opt(T.Number({ exclusiveMinimum: 0 })), reason: str }, { additionalProperties: false });
export type DecisionRule = Static<typeof DecisionRuleSchema>;

// prettier-ignore
export const GlobalConfigSchema = T.Object({ locale: Opt(LocaleEnum), theme: Opt(ThemeEnum), mainTab: Opt(MainTabEnum), historyTab: Opt(HistoryTabEnum), selectedRunId: Opt(T.Union([T.String(), T.Null()])), runResultFilter: Opt(RunResultFilterEnum), runQuery: Opt(T.String()), authenticityQuery: Opt(T.String()), selectedConfigName: Opt(T.String()), pipelineMode: Opt(PipelineModeEnum), verbose: Opt(T.Boolean()), onlyProviders: Opt(T.Record(T.String(), T.Array(T.String()))), modelFilter: Opt(T.Record(T.String(), T.String())), blacklist: Opt(T.Array(str)), modelMapping: Opt(T.Record(T.String(), T.String())), groupMapping: Opt(T.Record(T.String(), T.String())), channelParamOverride: Opt(T.Array(T.Object({ channels: T.Array(str, { minItems: 1 }), operations: T.Array(T.Record(T.String(), T.Unknown()), { minItems: 1 }) }))) });
export type GlobalConfigType = Static<typeof GlobalConfigSchema>;

export const ConfigSchema = T.Object({
  // prettier-ignore
  target: T.Object({ baseUrl: uri, systemAccessToken: str, userId: T.Integer({ minimum: 1 }), targetPrefix: Opt(str) }),
  testModelTypes: Opt(T.Array(ModelTypeEnum)),
  // Optional S3-compatible home for logs/verdict-cache.json and the run
  // artifacts, shared between every machine that runs the sync. Absent = local only.
  verdictStore: Opt(
    T.Object({
      endpoint: uri,
      bucket: str,
      accessKeyId: str,
      secretAccessKey: str,
      region: Opt(str),
      prefix: Opt(T.String()),
      encryptionKey: Opt(str),
    }),
  ),
  // Read-only access to the gateway's own logs, for `sync reconcile` (our logs
  // are not reachable through the scoped service token): a postgres DSN, or the
  // ClickHouse HTTP interface as http(s)://user:pass@host:8123/<database>.
  // Absent = the reconcile runs provider-side checks only.
  targetDb: Opt(T.Object({ url: str })),
  // Public IPs our gateway egresses from. When set, `sync reconcile` flags
  // upstream rows logged from any other address.
  targetEgressIps: Opt(T.Array(str)),
  // Grades live lanes on their own traffic in `targetDb` (the metadata cron, after
  // reverify) against the other lanes of the same model, quarantines clear
  // outliers as status 2 for a while and writes a daily per-lane rollup. Rates
  // are shares of the lane's requests; a peer multiple compares against the
  // pooled rate of every other lane serving that model in the same window.
  laneGrader: Opt(
    T.Object({
      providers: T.Array(str),
      dryRun: Opt(T.Boolean()),
      windowHours: Opt(T.Number({ minimum: 1, maximum: 48 })),
      minRequests: Opt(T.Integer({ minimum: 1 })),
      minUsers: Opt(T.Integer({ minimum: 1 })),
      emptyRate: Opt(T.Number({ minimum: 0, maximum: 1 })),
      emptyPeerMultiple: Opt(T.Number({ minimum: 1 })),
      shortRate: Opt(T.Number({ minimum: 0, maximum: 1 })),
      shortPeerMultiple: Opt(T.Number({ minimum: 1 })),
      errorRate: Opt(T.Number({ minimum: 0, maximum: 1 })),
      errorPeerMultiple: Opt(T.Number({ minimum: 1 })),
      errorPeerMargin: Opt(T.Number({ minimum: 0, maximum: 1 })),
      quarantineHours: Opt(T.Number({ minimum: 0.25 })),
      maxQuarantineHours: Opt(T.Number({ minimum: 0.25 })),
      strikeWindowDays: Opt(T.Number({ minimum: 1 })),
      candidateStrikes: Opt(T.Integer({ minimum: 2 })),
      maxShareOfModel: Opt(T.Number({ minimum: 0, maximum: 1 })),
      minLiveLanesPerModel: Opt(T.Integer({ minimum: 1 })),
      maxPerTick: Opt(T.Integer({ minimum: 1 })),
      // Usage inflation: a lane far faster than its peers that also bills far more
      // input than it cached (or than its peers average) on a handful of requests.
      // Acts even while dryRun holds the other rules: billed counts no model can
      // produce are fraud, not a quality call (a7 6714, 2026-11-10).
      inflationLive: Opt(T.Boolean()),
      inflationMinRequests: Opt(T.Integer({ minimum: 1 })),
      inflationSpeedMultiple: Opt(T.Number({ minimum: 1 })),
      inflationMinTokensPerSecond: Opt(T.Number({ minimum: 1 })),
      inflationPromptPerCached: Opt(T.Number({ minimum: 1 })),
      inflationPromptMultiple: Opt(T.Number({ minimum: 1 })),
      // Padding: replies billing over twice the streamed bytes plus 200 tokens.
      paddingMinReplies: Opt(T.Integer({ minimum: 1 })),
      paddingShare: Opt(T.Number({ minimum: 0, maximum: 1 })),
    }),
  ),
  skipUnprofitableText: Opt(T.Boolean()),
  pricing: Opt(
    T.Object({
      // Provider types whose per-token lanes are priced on whichever side (input or
      // output) costs more against the sticker's out:in (none by default).
      costlierSideTypes: Opt(T.Array(str)),
    }),
  ),
  // Off: a provider without a costFactor is priced without the margin floor.
  requireCostFactor: Opt(T.Boolean()),
  // Free lanes on a relay key whose spend is unlimited, or above this many USD, would
  // let free traffic drain a paid wallet. Set, such a provider publishes no free lane;
  // unset, the sync only warns at 2 USD.
  freeLaneKeyCapUsd: Opt(T.Number({ minimum: 0 })),
  globalConcurrency: Opt(T.Integer({ minimum: 1, maximum: 1000 })),
  perUpstreamConcurrency: Opt(T.Integer({ minimum: 1, maximum: 1000 })),
  blacklist: Opt(T.Array(str)),
  // Read by `sync decide` only, the running sync ignores them.
  rules: Opt(T.Array(DecisionRuleSchema)),
  // Per model glob, optionally per provider: a longer test timeout and body keys
  // merged into the functional probes (gemini-4-* thinks for 20 s before a token).
  probeOverrides: Opt(
    T.Array(
      T.Object({
        models: T.Array(str),
        providers: Opt(T.Array(str)),
        timeoutMs: Opt(T.Integer({ minimum: 1000, maximum: 600000 })),
        body: Opt(T.Record(T.String(), T.Unknown())),
      }),
    ),
  ),
  // Authenticity ladder rules that only log, per maker id (`deepseek`, `openai`,
  // ...) or `*` for every maker without its own entry. Absent: every rule
  // observes for every maker except anthropic. `[]` gives a maker's verdicts
  // authority.
  // Ask every lane sold as reading images or video to read one. Absent, none is asked.
  mediaProbe: Opt(T.Object({ exclude: Opt(T.Array(str)) })),
  authenticity: Opt(
    T.Object({
      observeOnly: Opt(T.Record(T.String(), T.Array(str))),
      // Maker ids whose `foreign` finding counts only when both identity probes name
      // another maker and neither names the maker itself (a genuine flash lite answers
      // "gpt-4o" to one probe and "gemini" to the other).
      foreignNeedsBothProbes: Opt(T.Array(str)),
      // Provider name to model globs that must return visible reasoning; a lane
      // that answers without it gets an expiring authenticity fail.
      requireReasoning: Opt(T.Record(T.String(), T.Array(str))),
      // Lanes exempt from requireReasoning, as provider/merchant with an optional
      // /model glob (a7/2846, a7/2846/kimi-*): a trusted seller keeps its lanes.
      reasoningWhitelist: Opt(T.Array(str)),
      // Model globs that always think when served properly (none by default). A lane
      // of one that never reasons, plainly or when asked, keeps serving under a
      // "-nothink" name so people pinning providers can see it.
      nothinkModels: Opt(T.Array(str)),
      // Hidden prefix per lane from the daily system prompt probe: billed input over
      // the model's zero (a referenceProviders lane, else the most common cluster).
      // An offset shared by minProviders independent providers is an account line;
      // a genuine lane on it with an obeyed system prompt, stable within
      // stableTolerance on two days and leaking only allowlisted signatures serves
      // as "-prefix" and the gateway deducts prefix_tokens. Other offsets above
      // noiseFloor are wrapper suspects (observe log); above the model's ceiling
      // (largest allowed cluster + ceilingMargin, or `ceilings`) an authenticity
      // fail. `clusters` adds allowed offsets per model or family.
      prefix: Opt(
        T.Object({
          noiseFloor: Opt(T.Integer({ minimum: 0 })),
          stableTolerance: Opt(T.Integer({ minimum: 0 })),
          minProviders: Opt(T.Integer({ minimum: 1 })),
          ceilingMargin: Opt(T.Integer({ minimum: 0 })),
          referenceProviders: Opt(T.Array(str)),
          signatures: Opt(T.Array(str)),
          clusters: Opt(T.Record(T.String(), T.Array(T.Integer()))),
          ceilings: Opt(T.Record(T.String(), T.Integer({ minimum: 0 }))),
          // Largest prefix the gateway deducts (default 500). A marked lane above
          // it keeps "-prefix" but carries prefix_tokens 0.
          absorbMax: Opt(T.Integer({ minimum: 0 })),
        }),
      ),
      // Invented cache reads (testing/cache-fraud.ts), a billing fraud rule for the
      // lane grader, never authenticity. Cached tokens over the lane's prefix on a
      // never-seen prompt count when above minExcess (1024); flagged when that
      // repeats on minDays (2) separate days within splitTolerance (5) percentage
      // points of read share.
      cacheFraud: Opt(
        T.Object({
          minExcess: Opt(T.Integer({ minimum: 0 })),
          splitTolerance: Opt(T.Number({ minimum: 0, maximum: 100 })),
          minDays: Opt(T.Integer({ minimum: 1 })),
        }),
      ),
      // Daily raw source facts on Google lanes (observe log `geminiSourceProbe`).
      // errorMarkers are substrings listed when the deliberately invalid request's
      // error body contains them.
      geminiSourceProbe: Opt(T.Object({ errorMarkers: Opt(T.Array(str)) })),
      // Words that fail the Anthropic-wire channel probe when its reply contains one
      // (case-insensitive): a relay that names its real backend.
      anthropicReplyDenylist: Opt(T.Array(str)),
      // The one-word answer battery: `repeats` per cell per ladder run
      // (default 3, 24 calls), Jensen-Shannon thresholds in bits (0.25 match,
      // 0.35 mismatch) and the valid answers a cell needs before it counts (10).
      answerFingerprint: Opt(
        T.Object({
          repeats: Opt(T.Integer({ minimum: 1, maximum: 10 })),
          matchBits: Opt(T.Number({ minimum: 0, maximum: 1 })),
          mismatchBits: Opt(T.Number({ minimum: 0, maximum: 1 })),
          minCellSamples: Opt(T.Integer({ minimum: 1 })),
        }),
      ),
    }),
  ),
  modelMapping: Opt(T.Record(T.String(), T.String())),
  pricingSources: Opt(PricingSourcesSchema),
  // Model metadata (keyed by bare name) that wins over every source, for figures
  // measured through one lane rather than the vendor's card.
  metadataOverrides: Opt(T.Record(str, MetadataOverrideSchema)),
  // Anthropic-vendor models (globs) that also publish a "[1m]" alias on their channel;
  // the alias appends `values` to request header `header` to route the long context.
  // prettier-ignore
  context1mAlias: Opt(T.Object({ models: T.Array(str), header: str, values: T.Array(str, { minItems: 1 }) })),
  // Splice upstream group labels before they become channel names: key is a
  // fragment (optionally `provider/fragment`), value replaces just that fragment.
  // Runs after the blacklist, so it renames a lane rather than readmitting one.
  groupMapping: Opt(T.Record(T.String(), T.String())),
  // Publish a paid model under EXTRA names on the SAME channels (one channel, N
  // published names, all routing to the same upstream + sharing pricing). For
  // pure rebrands/aliases (e.g. deepseek-v3.2-exp == deepseek-v3.2) where the alias
  // has no independent upstream source. Keyed by the base PUBLISHED name.
  modelAlias: Opt(T.Record(T.String(), T.Array(str))),
  // Published model globs whose lanes never self-disable on an error (auto_ban 0): the
  // gateway still fails a request over, but one bad call no longer pulls the lane.
  noAutoBan: Opt(T.Array(str)),
  // Deepest discount a paid lane may sell at, keyed by published model glob: grok at 0.95
  // keeps every grok lane at 5% of list or more, however cheap the relay is.
  maxDiscount: Opt(T.Record(T.String(), T.Number({ minimum: 0, maximum: 1 }))),
  // Inject a channel-level system prompt on every channel whose PUBLISHED model
  // matches the glob. `override` (default false) prepends ours to a user-supplied
  // system message; false only injects when the request carries none. Keyed by
  // model glob (micromatch). Used to lift soft refusals on CN models (deepseek/glm).
  // `providers` narrows a rule to those provider names, for a lane-specific prompt.
  // Empty prompt = clear a previously synced prompt from matching channels.
  // prettier-ignore
  systemPrompt: Opt(T.Array(T.Object({ models: T.Array(str, { minItems: 1 }), prompt: T.String(), override: Opt(T.Boolean()), providers: Opt(T.Array(str)) }))),
  // Extra channel param_override operations for channels whose NAME matches a
  // glob (micromatch): merged onto whatever override the channel already carries.
  // For upstreams that 400 on a sampler field only some lanes reject.
  // prettier-ignore
  channelParamOverride: Opt(T.Array(T.Object({ channels: T.Array(str, { minItems: 1 }), operations: T.Array(T.Record(T.String(), T.Unknown()), { minItems: 1 }) }))),
  // prettier-ignore
  rateLimit: Opt(T.Object({
    // success = successful requests per window; total = attempts incl. failures
    // (0/absent = unlimited attempts, failures never burn the budget). windowMinutes
    // overrides the global window per model (scarce media: e.g. 60 = 1/hour).
    // modality = default cap per model type (resolved by inferModelType); new models
    // inherit it with no config edit. models globs OVERRIDE the modality default.
    modality: Opt(T.Record(ModelTypeEnum, T.Object({
      success: T.Integer({ minimum: 1 }),
      total: Opt(T.Integer({ minimum: 0 })),
      windowMinutes: Opt(T.Integer({ minimum: 1, maximum: 10080 })),
    }))),
    models: Opt(T.Record(T.String(), T.Object({
      success: T.Integer({ minimum: 1 }),
      total: Opt(T.Integer({ minimum: 0 })),
      windowMinutes: Opt(T.Integer({ minimum: 1, maximum: 10080 })),
    }))),
  })),
  // prettier-ignore
  dataPolicies: Opt(T.Record(T.String(), T.Object({ seatCountry: Opt(T.String({ pattern: "^[A-Z]{2}$" })), providerName: Opt(str), prompts: Opt(DataPolicyPromptsEnum), transfer: Opt(DataPolicyTransferEnum) }))),
  providers: T.Array(AnyProviderSchema, { minItems: 1 }),
});

export type ConfigSchemaType = Static<typeof ConfigSchema>;
