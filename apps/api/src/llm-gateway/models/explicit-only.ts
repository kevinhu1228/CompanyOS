/**
 * Managed models the platform never picks by itself: not as the default, the
 * image model or a fallback, and a retired id moves to one only when it is
 * that id's named replacement (Kimi K3.1 Pro → Amazon Ergo). A person, an
 * agent's `model`, a workspace default or `LLM_GATEWAY_DEFAULT_MODEL` must name
 * one. These are the most expensive managed models: Kimi, as Platinum's
 * first-listed model, was every workspace's default until 2026-11-30, and Ergo
 * replaced Kimi. No imports: the routing policy reads it without the API
 * config.
 */
const EXPLICIT_ONLY_MANAGED = /^(kortix\/)?(kimi-|ergo-)/;

export function isExplicitOnlyManagedModelId(id: string): boolean {
  return EXPLICIT_ONLY_MANAGED.test(id);
}
