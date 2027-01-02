import { parseJsonObject } from "@core/sync/option-store";
import { toBareName } from "@core/catalog/bare-name";
import {
  CHANNEL_TYPES,
  getTaskModelOverride,
} from "@core/catalog/constants/channel-types";
import {
  ENDPOINT_DEFAULT_PATHS,
  MODEL_TYPE_CANONICAL_ENDPOINT,
  normalizeEndpointType,
} from "@core/catalog/constants/endpoints";
import {
  inferModelType,
  isModerationModel,
} from "@core/catalog/constants/inference";
import type { ModelType } from "@core/types";
import {
  isRoutingOnlyAlias,
  parseModelList,
} from "@core/catalog/constants/patterns";
import { inferVendorFromModelName } from "@core/catalog/constants/vendor-matchers";
import { type BasellmEntry, buildMetadataMap } from "@core/catalog/metadata";
import {
  buildModelMetadata,
  configuredDescription,
  deriveTagsFromMetadata,
  looksTruncated,
  knowsModel,
  resolveSourceMetadata,
} from "@core/pricing/resolver";
import type { PricingSource } from "@core/pricing/sources/types";
import type { Channel, DesiredModelSpec } from "@core/types";
import { consola } from "consola";

// Prefer the non-truncated, then the longer description. Keeps the current
// OpenRouter win when both are complete; lets ePhone's full text override a
// truncated OpenRouter stub.
export function pickBetterDescription(
  primary: string | undefined,
  fallback: string | undefined,
): string | undefined {
  if (!primary) return fallback;
  if (!fallback) return primary;
  const primaryTrunc = looksTruncated(primary);
  const fallbackTrunc = looksTruncated(fallback);
  if (primaryTrunc && !fallbackTrunc) return fallback;
  if (!primaryTrunc && fallbackTrunc) return primary;
  return fallback.length > primary.length ? fallback : primary;
}

// exposed -> upstream from every channel's model_mapping. First-wins for determinism.
function buildChannelModelUpstream(channels: Channel[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const ch of channels) {
    if (!ch.model_mapping) continue;
    try {
      const mm = JSON.parse(ch.model_mapping) as Record<string, string>;
      for (const [exposed, upstream] of Object.entries(mm))
        if (!map.has(exposed)) map.set(exposed, upstream);
    } catch (err) {
      consola.warn(
        `Channel "${ch.name}" has unparseable model_mapping: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return map;
}

// Model names served by an AIHORDE-type channel. These need the `aihorde`
// endpoint (async task, POST /v1/videos), NOT the sync `image-generation` the
// image model-type would otherwise pick.
export function buildAiHordeModels(channels: Channel[]): Set<string> {
  const set = new Set<string>();
  for (const ch of channels) {
    if (ch.type !== CHANNEL_TYPES.AIHORDE) continue;
    for (const m of parseModelList(ch.models))
      if (!isRoutingOnlyAlias(m)) set.add(m);
  }
  return set;
}

// Model names served by a RUNWARE-type channel. Runware image inference is
// synchronous, so unlike aihorde these pin the sync image endpoint. They are
// named by AIR alias (wai-illustrious), which infers no model type on its own.
export function buildRunwareModels(channels: Channel[]): Set<string> {
  const set = new Set<string>();
  for (const ch of channels) {
    if (ch.type !== CHANNEL_TYPES.RUNWARE) continue;
    for (const m of parseModelList(ch.models))
      if (!isRoutingOnlyAlias(m)) set.add(m);
  }
  return set;
}

// Model names served by a TYPESAFE-type channel: decisions only, no chat surface.
export function buildTypeSafeModels(channels: Channel[]): Set<string> {
  const set = new Set<string>();
  for (const ch of channels) {
    if (ch.type !== CHANNEL_TYPES.TYPESAFE) continue;
    for (const m of parseModelList(ch.models))
      if (!isRoutingOnlyAlias(m)) set.add(m);
  }
  return set;
}

export const TYPESAFE_ENDPOINTS = JSON.stringify({
  "typesafe-decisions": ENDPOINT_DEFAULT_PATHS["typesafe-decisions"],
});

export interface ToolEvidence {
  supportsTools: boolean;
  supportsParallelTools: boolean;
}

export interface MediaEvidence {
  vision: boolean;
  video: boolean;
}

/**
 * False for a published name whose every lane is proven blind. One lane that
 * reads it, or was never asked, keeps what the sources claim. Live lanes count
 * too, so a run over one provider does not judge a name others also serve.
 */
export function collectMediaEvidence(
  live: Channel[],
  desired: Channel[],
): Map<string, MediaEvidence> {
  const lanes = new Map<
    string,
    { models: string; caps: Record<string, unknown> }
  >();
  for (const c of [...live.filter((c) => c.status !== 2), ...desired]) {
    const caps = parseJsonObject(c.setting).capabilities;
    lanes.set(c.name, {
      models: c.models,
      caps: {
        ...lanes.get(c.name)?.caps,
        ...(caps && typeof caps === "object" ? caps : {}),
      },
    });
  }
  const out = new Map<string, MediaEvidence>();
  for (const lane of lanes.values())
    for (const name of parseModelList(lane.models)) {
      const cur = out.get(name) ?? { vision: false, video: false };
      if (lane.caps.vision !== false) cur.vision = true;
      if (lane.caps.video !== false) cur.video = true;
      out.set(name, cur);
    }
  return out;
}

export function buildDesiredModels(opts: {
  channels: Channel[];
  originalEndpointsByName: Map<string, string[]>;
  normalizedEndpointsByName: Map<string, string[]>;
  endpointPaths: Map<string, { path: string; method: string }>;
  reverseMapping: Map<string, string>;
  basellmEntries: BasellmEntry[];
  openRouterDescriptions: Map<string, string>;
  modelMapping: Record<string, string>;
  metadataByUpstream: Record<string, Record<string, unknown>>;
  pricingSources: PricingSource[];
  /** Live tool-probe verdicts from this run, keyed by published model name. */
  toolEvidence: Map<string, ToolEvidence>;
  mediaEvidence: Map<string, MediaEvidence>;
  /** Existing target metadata, keyed by model name. */
  snapshotMetadata: Map<string, Record<string, unknown>>;
  /** publishAs name -> the model it was split from, so the split name inherits
   *  the base model's description, context and dates (no source knows `or-x`). */
  publishAliasBase: Map<string, string>;
}): Map<string, DesiredModelSpec> {
  const models = new Map<string, DesiredModelSpec>();
  // publishAs also renames raw upstream ids to plain names (`glm-5.3-flash (free)`
  // to `glm-5.3-flash`); the sources know the published name, so only a name they
  // do not know (a split like `or-x`) falls back to the id it came from.
  const metadataName = (modelName: string): string => {
    const base = opts.publishAliasBase.get(toBareName(modelName));
    if (!base) return modelName;
    const known = resolveSourceMetadata(
      modelName,
      opts.pricingSources,
      opts.reverseMapping,
    );
    return knowsModel(known) ? modelName : base;
  };

  const channelModelUpstream = buildChannelModelUpstream(opts.channels);
  const aiHordeModels = buildAiHordeModels(opts.channels);
  const runwareModels = buildRunwareModels(opts.channels);
  const typeSafeModels = buildTypeSafeModels(opts.channels);

  for (const channel of opts.channels) {
    for (const modelName of parseModelList(channel.models)) {
      if (isRoutingOnlyAlias(modelName)) continue;
      const vendor = inferVendorFromModelName(modelName);
      const upstreamFromChannel = channelModelUpstream.get(modelName);
      // AIHORDE models are async image tasks: pin the aihorde endpoint so
      // new-api's metadata-endpoint override doesn't publish a sync image
      // endpoint the model can't serve.
      if (aiHordeModels.has(modelName)) {
        models.set(modelName, {
          model_name: modelName,
          vendor: "aihorde",
          endpoints: JSON.stringify({ aihorde: "/v1/videos" }),
        });
        continue;
      }
      if (runwareModels.has(modelName)) {
        models.set(modelName, {
          model_name: modelName,
          vendor: "runware",
          endpoints: JSON.stringify({
            "image-generation": "/v1/images/generations",
          }),
        });
        continue;
      }
      if (typeSafeModels.has(modelName)) {
        const metadata = opts.metadataByUpstream[modelName];
        models.set(modelName, {
          model_name: modelName,
          // The channel type is the decisions protocol, not the maker: Mercury Decide is Inception's.
          vendor: vendor ?? "typesafe",
          endpoints: TYPESAFE_ENDPOINTS,
          ...(metadata ? { metadata: JSON.stringify(metadata) } : {}),
        });
        continue;
      }
      // A classifier serves /v1/moderations and no other surface. Without the
      // pin it inherits the upstream's chat endpoint and the catalog lists it
      // as a chat model, which it cannot serve.
      if (isModerationModel(modelName)) {
        models.set(modelName, {
          model_name: modelName,
          vendor,
          endpoints: JSON.stringify({ moderations: "/v1/moderations" }),
        });
        continue;
      }
      const originalEps =
        opts.originalEndpointsByName.get(modelName) ??
        (upstreamFromChannel
          ? opts.originalEndpointsByName.get(upstreamFromChannel)
          : undefined) ??
        opts.originalEndpointsByName.get(
          opts.reverseMapping.get(modelName) ?? "",
        );
      let endpoints: string | undefined;
      if (originalEps) {
        const epMap: Record<string, string> = {};
        for (const origEp of originalEps) {
          const normalized = normalizeEndpointType(origEp);
          const path =
            opts.endpointPaths.get(origEp)?.path ??
            ENDPOINT_DEFAULT_PATHS[normalized];
          // A relay lists a junk "0" endpoint type whose "path" is "openai"; the
          // gateway rejects any path that is not absolute.
          if (path?.startsWith("/")) epMap[normalized] = path;
        }
        if (Object.keys(epMap).length > 0) endpoints = JSON.stringify(epMap);
      } else {
        const canonicalEp =
          MODEL_TYPE_CANONICAL_ENDPOINT[inferModelType(modelName)];
        if (canonicalEp) {
          const path = ENDPOINT_DEFAULT_PATHS[canonicalEp];
          if (path) endpoints = JSON.stringify({ [canonicalEp]: path });
        }
      }
      models.set(modelName, { model_name: modelName, vendor, endpoints });
    }
  }

  // Also resolve metadata under each name's bare form so a `{model}:free`
  // published name inherits the base model's description/tags (the fuzzy index
  // has no `:free` key).
  const metadataMap = buildMetadataMap({
    modelNames: new Set([
      ...models.keys(),
      ...[...models.keys()].map((n) => toBareName(n)),
      ...opts.publishAliasBase.values(),
    ]),
    basellmEntries: opts.basellmEntries,
    openRouterDescriptions: opts.openRouterDescriptions,
    modelMapping: opts.modelMapping,
  });
  for (const [modelName, spec] of models) {
    const aliasBase = opts.publishAliasBase.get(toBareName(modelName));
    const meta =
      metadataMap.get(modelName) ??
      metadataMap.get(toBareName(modelName)) ??
      (aliasBase ? metadataMap.get(aliasBase) : undefined);
    if (meta?.tags) spec.tags = meta.tags;
    // ePhone (and other pricing sources) carry full descriptions; OpenRouter's is
    // often truncated. Take the fuller/non-truncated of the two.
    const sourceDescription = resolveSourceMetadata(
      metadataName(modelName),
      opts.pricingSources,
      opts.reverseMapping,
    ).description;
    const chosen =
      configuredDescription(modelName) ??
      pickBetterDescription(meta?.description, sourceDescription);
    if (chosen) spec.description = chosen;
  }

  const modelTypeByName = new Map<string, ModelType>();
  for (const [modelName, spec] of models) {
    const upstreamFromChannel = channelModelUpstream.get(modelName);
    const originalName = opts.reverseMapping.get(modelName) ?? modelName;
    const eps =
      opts.normalizedEndpointsByName.get(modelName) ??
      (upstreamFromChannel
        ? opts.normalizedEndpointsByName.get(upstreamFromChannel)
        : undefined) ??
      opts.normalizedEndpointsByName.get(originalName);
    const isAiHorde = aiHordeModels.has(modelName);
    // Diffusion checkpoints are named after the checkpoint, so name inference
    // reads them as text (epicrealism, rev-animated, pony-diffusion-v6-xl). The
    // serving channel is the only reliable signal, and both image-only
    // providers must be consulted: keying on AI Horde alone left every Runware
    // checkpoint typed text whenever its endpoints were missing.
    const modelType =
      isAiHorde || runwareModels.has(modelName)
        ? "image"
        : inferModelType(modelName, eps);
    modelTypeByName.set(modelName, modelType);
    const typeTag = modelType.charAt(0).toUpperCase() + modelType.slice(1);
    const isTaskModel =
      isAiHorde ||
      eps?.includes("openai-video") ||
      eps?.includes("aihorde") ||
      (!eps && getTaskModelOverride(modelName) !== undefined);
    const prefix = isTaskModel ? `${typeTag},Task` : typeTag;
    const sourceTags = deriveTagsFromMetadata(
      resolveSourceMetadata(
        metadataName(modelName),
        opts.pricingSources,
        opts.reverseMapping,
      ),
    );
    const rawTags = [prefix, spec.tags ?? "", sourceTags.join(",")]
      .filter(Boolean)
      .join(",");
    const seen = new Set<string>();
    const readable = opts.mediaEvidence.get(modelName);
    const deduped = parseModelList(rawTags)
      .filter(
        (tag) =>
          !(readable?.vision === false && tag.toLowerCase() === "vision") &&
          !(readable?.video === false && tag.toLowerCase() === "video"),
      )
      .filter(
        (tag) => !seen.has(tag.toLowerCase()) && seen.add(tag.toLowerCase()),
      )
      .join(",");
    spec.tags =
      deduped.length > 255
        ? deduped.slice(0, deduped.lastIndexOf(",", 255) || 255)
        : deduped;
  }

  for (const [modelName, spec] of models) {
    const upstream = channelModelUpstream.get(modelName) ?? modelName;
    const lookupName = metadataName(modelName);
    // No source knows a split name like `or-x`, but the base row already carries
    // the metadata the base resolved to.
    const baseStored =
      lookupName !== modelName
        ? opts.snapshotMetadata.get(lookupName)
        : undefined;
    const configured =
      opts.metadataByUpstream[upstream] ?? opts.metadataByUpstream[modelName];
    const override =
      baseStored || configured ? { ...baseStored, ...configured } : undefined;
    const merged =
      buildModelMetadata({
        modelName: lookupName,
        sources: opts.pricingSources,
        reverseMapping: opts.reverseMapping,
        override,
        modelType: modelTypeByName.get(modelName),
      }) ?? {};
    // Tool-capability policy: live probe evidence beats source CLAIMS; without fresh
    // evidence, keep the target's existing verdict (prior probe/backfill) so a
    // transient-skipped run never resurrects a wrong claim.
    const evidence = opts.toolEvidence.get(modelName);
    const prior = opts.snapshotMetadata.get(modelName);
    if (evidence) {
      merged.supportsTools = evidence.supportsTools;
      merged.supportsParallelTools = evidence.supportsTools
        ? evidence.supportsParallelTools
        : false;
    } else if (prior) {
      if (typeof prior.supportsTools === "boolean")
        merged.supportsTools = prior.supportsTools;
      if (typeof prior.supportsParallelTools === "boolean")
        merged.supportsParallelTools = prior.supportsParallelTools;
    }
    const readable = opts.mediaEvidence.get(modelName);
    for (const [kind, flag, modality] of [
      ["vision", "supportsVision", "image"],
      ["video", "supportsVideo", "video"],
    ] as const) {
      if (readable?.[kind] !== false || !merged[flag]) continue;
      merged[flag] = false;
      if (Array.isArray(merged.inputModalities))
        merged.inputModalities = merged.inputModalities.filter(
          (m) => m !== modality,
        );
    }
    if (Object.keys(merged).length > 0) spec.metadata = JSON.stringify(merged);
  }

  return models;
}

export function collectResponsesApiModels(
  channels: Channel[],
  normalizedEndpointsByName: Map<string, string[]>,
  reverseMapping: Map<string, string>,
  modelMapping: Record<string, string>,
): string[] {
  const result: string[] = [];
  for (const channel of channels) {
    for (const modelName of parseModelList(channel.models)) {
      const mappedName = modelMapping?.[modelName] ?? modelName;
      const originalName = reverseMapping.get(mappedName) ?? mappedName;
      const eps =
        normalizedEndpointsByName.get(modelName) ??
        normalizedEndpointsByName.get(originalName);
      if (eps?.includes("openai-response")) result.push(mappedName);
    }
  }
  return result;
}
