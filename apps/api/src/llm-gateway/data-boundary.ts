/**
 * Which Bedrock models keep their data in the EU: the account's own Amazon
 * Bedrock key on an `eu-*` endpoint, with a bare model id (served in that
 * region) or an `eu.` inference profile (served inside EU regions).
 *
 * The EU data boundary (accounts/data-boundary.ts) refuses no model: every
 * model and provider works, and where its data goes depends on its setup. A
 * workspace with the boundary on defaults to the newest model this rule
 * accepts (resolution/default-model.ts).
 */
import { BEDROCK_PROVIDER_ID } from '../secrets/llm-credential-names';
import { resolveCatalogUpstream } from './models/provider-registry';
import { normalizeBedrockInferenceProfileRegion } from './resolution/descriptors';

// AWS's cross-region inference-profile prefixes: `global`, `apac`, `us-gov`,
// and a two-letter geography (us, eu, jp, au, ca, in, …). Every two-letter
// prefix counts, so a geography AWS adds later is refused, never passed as a
// bare id. No Bedrock model vendor has a two-letter name.
const PROFILE_PREFIX = /^(global|apac|us-gov|[a-z]{2})\./;

// The only id shapes the rule reads: dotted lowercase segments
// (`vendor.model`, or `<profile>.vendor.model`) with an optional `:version`
// suffix (`:0`, `:0:200k`). An ARN (`arn:aws:bedrock:…:inference-profile/…`
// names its own regions), a path, or any other shape is refused, never read
// as a bare id: an allow-list, so a shape AWS adds later fails closed. A
// segment holds no dot, so the repeat cannot backtrack exponentially (ReDoS).
const MODEL_ID_SHAPE = /^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9_-]*)+(:[a-z0-9]+){0,2}$/;

export function isEuAwsRegion(region: string | null | undefined): boolean {
  return /^eu-[a-z]+-\d+$/.test((region ?? '').trim().toLowerCase());
}

/**
 * Whether a Bedrock model id stays in the EU on an endpoint in `region`: the
 * endpoint is in the EU, and the id (after the endpoint-geography rewrite the
 * gateway applies to Anthropic profiles) is bare or an `eu.` profile.
 */
export function bedrockModelStaysInEu(modelId: string, region: string | null | undefined): boolean {
  if (!isEuAwsRegion(region)) return false;
  const invoked = normalizeBedrockInferenceProfileRegion(modelId, region);
  return isEuNativeBedrockId(invoked);
}

/** A Bedrock model id that names the EU itself: an `eu.` profile or a bare id, served without a rewrite. */
export function isEuNativeBedrockId(modelId: string): boolean {
  if (!MODEL_ID_SHAPE.test(modelId)) return false;
  const prefix = PROFILE_PREFIX.exec(modelId)?.[1];
  return prefix === undefined || prefix === 'eu';
}

/** Whether a wire model id keeps its data in the EU on a Bedrock key whose region is `bedrockRegion`. */
export function dataBoundaryAllowsModel(wireModel: string, bedrockRegion: string | null | undefined): boolean {
  const slash = wireModel.indexOf('/');
  if (slash === -1 || wireModel.slice(0, slash) !== BEDROCK_PROVIDER_ID) return false;
  const modelId = wireModel.slice(slash + 1);
  // Only the native Bedrock runtime transport: the OpenAI-compatible Bedrock
  // endpoints are not region-pinned the same way.
  if (resolveCatalogUpstream(BEDROCK_PROVIDER_ID, modelId)?.kind !== 'bedrock') return false;
  return bedrockModelStaysInEu(modelId, bedrockRegion);
}
