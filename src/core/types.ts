export const MODEL_TYPES = [
  "text",
  "image",
  "video",
  "audio",
  "embedding",
] as const;
export type ModelType = (typeof MODEL_TYPES)[number];

export const MANAGED_OPTION_KEYS = [
  "GroupRatio",
  "UserUsableGroups",
  "AutoGroups",
  "DefaultUseAutoGroup",
  "ModelRatio",
  "CompletionRatio",
  "ModelPrice",
  "ImageRatio",
  "CacheRatio",
  "CreateCacheRatio",
  "AudioRatio",
  "AudioCompletionRatio",
  "ModelQuotaType",
  "ModelGridPricing",
  "billing_setting.billing_mode",
  "billing_setting.billing_expr",
  "global.chat_completions_to_responses_policy",
  "ModelRequestRateLimitModels",
] as const;

export const GROUP_OPTION_KEYS = [
  "GroupRatio",
  "UserUsableGroups",
  "AutoGroups",
] as const;

// A model on an enabled channel must hold an entry in at least one of these or
// the gateway answers "not priced by the administrator".
export const PRICING_KEYS = [
  "ModelRatio",
  "ModelPrice",
  "billing_setting.billing_expr",
] as const;

export const MODEL_OPTION_KEYS = [
  "ModelRatio",
  "CompletionRatio",
  "ModelPrice",
  "ImageRatio",
  "CacheRatio",
  "CreateCacheRatio",
  "AudioRatio",
  "AudioCompletionRatio",
  "ModelQuotaType",
  "ModelGridPricing",
  "billing_setting.billing_mode",
  "billing_setting.billing_expr",
  "ModelRequestRateLimitModels",
] as const;
export type ModelOptionKey = (typeof MODEL_OPTION_KEYS)[number];

export const PAGINATION = {
  DEFAULT_PAGE_SIZE: 100,
  START_PAGE_ZERO: 0,
  START_PAGE_ONE: 1,
} as const;
export const TIMEOUTS = { MODEL_TEST_MS: 20000 } as const;

export interface GroupInfo {
  name: string;
  description: string;
  ratio: number;
  models: string[];
  channelType: number;
}

export interface Vendor {
  id: number;
  name: string;
  icon?: string;
}

export interface ProviderReport {
  name: string;
  success: boolean;
  groups: number;
  models: number;
  tokens: { created: number; existing: number; deleted: number };
  laneKeys?: {
    cached: number;
    revealed: number;
    evictedProbe: number;
    evictedGateway: number;
    rejected: number;
  };
  /** Ran, but some lanes were missing: keep the provider out of the delete set. */
  deletesWithheld?: boolean;
  /** Exposed models the upstream could not describe this run: their lanes are kept. */
  unverifiedModels?: string[];
  error?: string;
}

export interface Channel {
  id?: number;
  name: string;
  type: number;
  key: string;
  base_url: string;
  models: string;
  group: string;
  priority: number;
  weight?: number;
  status: number;
  tag?: string;
  remark?: string;
  model_mapping?: string;
  setting?: string;
  workflow_templates?: string;
  auto_ban?: number;
  param_override?: string;
  header_override?: string;
  /** JSON from the gateway; carries status_reason for auto disabled channels. */
  other_info?: string;
}

export interface ModelMeta {
  id?: number;
  model_name: string;
  vendor_id?: number;
  endpoints?: string;
  description?: string;
  tags?: string;
  metadata?: string;
  status?: number;
  sync_official?: number;
}

export interface MergedGroup {
  name: string;
  ratio: number;
  description: string;
  provider: string;
}

export type PricingSourceName =
  | "litellm"
  | "openrouter"
  | "basellm"
  | "llm-prices"
  | "models-dev"
  | "aipricing"
  | "genai-prices"
  | "ephone"
  | "curated"
  | "channel";

export interface MergedModel {
  ratio: number;
  completionRatio: number;
  modelPrice?: number;
  imageRatio?: number;
  quotaType?: number;
  cacheRatio?: number;
  createCacheRatio?: number;
  audioRatio?: number;
  audioCompletionRatio?: number;
  billingMode?: string;
  billingExpr?: string;
  pricingVersion?: string;
}

export interface DesiredModelSpec {
  model_name: string;
  vendor?: string;
  endpoints?: string;
  description?: string;
  tags?: string;
  metadata?: string;
}

type GridPricingRow = Record<string, string | number> & { Pricing: number };
export type GridPricingInfo = GridPricingRow[];

export interface ManagedOptionMaps {
  groupRatio: Record<string, number>;
  userUsableGroups: Record<string, string>;
  autoGroups: string[];
  modelRatio: Record<string, number>;
  completionRatio: Record<string, number>;
  modelPrice: Record<string, number>;
  imageRatio: Record<string, number>;
  cacheRatio: Record<string, number>;
  createCacheRatio: Record<string, number>;
  audioRatio: Record<string, number>;
  audioCompletionRatio: Record<string, number>;
  modelQuotaType: Record<string, number>;
  modelGridPricing: Record<string, GridPricingInfo>;
  billingMode: Record<string, string>;
  billingExpr: Record<string, string>;
  defaultUseAutoGroup: boolean;
  responsesApiModels: string[];
  modelRateLimits: Record<string, number[]>;
}

export const MODEL_OPTION_FIELD: Record<
  ModelOptionKey,
  keyof Pick<
    ManagedOptionMaps,
    | "modelRatio"
    | "completionRatio"
    | "modelPrice"
    | "imageRatio"
    | "cacheRatio"
    | "createCacheRatio"
    | "audioRatio"
    | "audioCompletionRatio"
    | "modelQuotaType"
    | "modelGridPricing"
    | "billingMode"
    | "billingExpr"
    | "modelRateLimits"
  >
> = {
  ModelRatio: "modelRatio",
  CompletionRatio: "completionRatio",
  ModelPrice: "modelPrice",
  ImageRatio: "imageRatio",
  CacheRatio: "cacheRatio",
  CreateCacheRatio: "createCacheRatio",
  AudioRatio: "audioRatio",
  AudioCompletionRatio: "audioCompletionRatio",
  ModelQuotaType: "modelQuotaType",
  ModelGridPricing: "modelGridPricing",
  "billing_setting.billing_mode": "billingMode",
  "billing_setting.billing_expr": "billingExpr",
  ModelRequestRateLimitModels: "modelRateLimits",
};

export interface DesiredState {
  channels: Channel[];
  models: Map<string, DesiredModelSpec>;
  options: ManagedOptionMaps;
  managedProviders: Set<string>;
  /** provider tag -> exposed models whose lanes must not be deleted this run */
  unverifiedLanes: Map<string, Set<string>>;
  mappingSources: Set<string>;
}

export interface TargetSnapshot {
  channels: Channel[];
  models: ModelMeta[];
  vendors: Vendor[];
  options: Record<string, string>;
  /**
   * Stock new-api: it shares the gateway with an admin who also creates channels,
   * models, prices and groups, so only what the sync itself published is its own.
   */
  vanilla: boolean;
}

export type DiffOperation<T> =
  | { type: "create"; key: string; value: T }
  | { type: "update"; key: string; existing: T; value: T }
  | { type: "delete"; key: string; existing: T };

export interface SyncDiff {
  channels: DiffOperation<Channel>[];
  models: DiffOperation<ModelMeta>[];
  options: DiffOperation<string>[];
  /** Status changes the sync makes for authenticity (sync/auth-status.ts). */
  authStatus?: AuthStatusPlan;
}

export interface AuthStatusPlan {
  disable: { channel: string; key: string }[];
  restore: { channel: string; keys: string[] }[];
}

export interface ApplyError {
  phase: "options" | "channels" | "models" | "cleanup";
  key: string;
  message: string;
}

export interface EntityChangeSet {
  created: string[];
  updated: string[];
  deleted: string[];
}

export interface PricingAudit {
  dropped: { key: string; names: string[] }[];
  healed: { key: string; names: string[] }[];
}

export interface ApplyReport {
  channels: EntityChangeSet & { orphanAbilitiesDeleted: number };
  models: EntityChangeSet & { orphansDeleted: number };
  options: { updated: string[] };
  pricing: PricingAudit;
  errors: ApplyError[];
}

export interface SyncRunResult {
  success: boolean;
  providerReports: ProviderReport[];
  desired: DesiredState;
  diff: SyncDiff;
  apply: ApplyReport;
  elapsedMs: number;
}
