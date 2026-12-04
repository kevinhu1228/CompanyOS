'use client';

/**
 * React port of the SolidJS `context/models.tsx` from the OpenCode reference app.
 *
 * Provides:
 * - Model visibility (show/hide per model, persisted in localStorage)
 * - Recent models (up to 5, persisted)
 * - "Latest" logic (models released within 6 months, newest per family shown by default)
 * - Variant persistence per model
 *
 * Uses localStorage instead of Solid's persisted store, with a React-compatible
 * zustand-like pattern via useState + useCallback.
 */

import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { ModelKey } from '../core/models/model-key';
import { computeLatestSet, createModelVisibility } from '../core/models/model-visibility';
import { safeSetItem } from '../platform/storage/managed-storage';
import { registerIdentityReset } from './identity-reset-registry';
import type { FlatModel } from './model-flatten';
import { shouldSetSessionAgentName } from './session-agent-name-guard';

// ============================================================================
// Types
// ============================================================================

export { modelKeyToWire, wireToModelKey, type ModelKey } from '../core/models/model-key';

type Visibility = 'show' | 'hide';

interface UserEntry extends ModelKey {
  visibility: Visibility;
  favorite?: boolean;
}

interface ModelStore {
  user: UserEntry[];
  recent: ModelKey[];
  variant: Record<string, string | undefined>;
  /**
   * Models the user starred in the picker, newest last. Separate from `user`
   * (the show/hide pins): a favorite never changes what the default view shows.
   */
  favorites?: ModelKey[];
  /** Persisted per-agent model selection so it survives refresh/new tabs */
  selectedModel?: Record<string, ModelKey | undefined>;
  /** Per-session agent name — keyed by sessionId so each session remembers its own agent */
  sessionAgentName?: Record<string, string | undefined>;
  /**
   * Globally last-used agent name. Persisted so the dashboard (no sessionId) and
   * freshly-created sessions inherit the agent the user most recently picked,
   * instead of resetting to the first agent in the list on every reload.
   */
  lastAgentName?: string;
  /**
   * The agent last picked in a new composer, keyed by workspace id. The next
   * new session in that workspace starts on it (`resolveCurrentAgentName`).
   */
  projectAgentName?: Record<string, string | undefined>;
  /** Per-session model selection — keyed by sessionId so each session remembers its own model across reloads */
  sessionModel?: Record<string, ModelKey | undefined>;
  /** The server's `atMs` of the fallback switch each `sessionModel` pick was made over. A newer switch outranks the pick. */
  sessionModelFallbackAt?: Record<string, number>;
  /**
   * User-chosen global default model (set during onboarding setup wizard).
   * Takes priority over agent.model but yields to per-session and per-agent selections.
   * This ensures the user's explicit choice during setup is respected everywhere.
   */
  globalDefault?: ModelKey;
}

// ============================================================================
// LocalStorage persistence
// ============================================================================

const STORE_KEY = 'kortix-model-store-v1';
/** The key before 2026-11-06. `loadStore` moves a value saved under it to `STORE_KEY` once. */
const LEGACY_STORE_KEY = 'opencode-model-store-v1';

/**
 * Cap the per-session maps (`sessionModel`, `sessionAgentName`). They're keyed
 * by durable session UUIDs, so without a cap they'd accumulate one entry per
 * session the user ever opens — a slow but real localStorage leak. Keep the
 * most-recently-touched N (map key order is a good-enough recency proxy).
 */
const MAX_SESSION_ENTRIES = 200;

function capSessionMap<V>(map: Record<string, V> | undefined): Record<string, V> | undefined {
  if (!map) return map;
  const keys = Object.keys(map);
  if (keys.length <= MAX_SESSION_ENTRIES) return map;
  const kept = keys.slice(-MAX_SESSION_ENTRIES);
  return Object.fromEntries(kept.map((k) => [k, map[k]])) as Record<string, V>;
}

/**
 * Guarantee the persisted store's shape no matter what localStorage holds.
 * Proven live (2026-08-26): a malformed persisted model store
 * value crashed every route with "a.user is not iterable" because consumers
 * iterate `store.user` and `loadStore` returned `JSON.parse(raw)` unvalidated.
 * Corrupt or legacy data degrades to defaults — it never throws downstream.
 */
export function sanitizeModelStore(raw: unknown): ModelStore {
  const isObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isObj(raw)) return { user: [], recent: [], variant: {} };
  const objArray = <T>(v: unknown): T[] =>
    Array.isArray(v) ? (v.filter((e) => isObj(e)) as T[]) : [];
  const out: ModelStore = {
    user: objArray<UserEntry>(raw.user),
    recent: objArray<ModelKey>(raw.recent),
    variant: isObj(raw.variant) ? (raw.variant as ModelStore['variant']) : {},
  };
  if (Array.isArray(raw.favorites)) out.favorites = objArray<ModelKey>(raw.favorites);
  if (isObj(raw.selectedModel)) out.selectedModel = raw.selectedModel as ModelStore['selectedModel'];
  if (isObj(raw.sessionAgentName)) out.sessionAgentName = raw.sessionAgentName as ModelStore['sessionAgentName'];
  if (typeof raw.lastAgentName === 'string') out.lastAgentName = raw.lastAgentName;
  if (isObj(raw.projectAgentName)) out.projectAgentName = raw.projectAgentName as ModelStore['projectAgentName'];
  if (isObj(raw.sessionModel)) out.sessionModel = raw.sessionModel as ModelStore['sessionModel'];
  if (isObj(raw.sessionModelFallbackAt)) out.sessionModelFallbackAt = raw.sessionModelFallbackAt as ModelStore['sessionModelFallbackAt'];
  if (isObj(raw.globalDefault)) out.globalDefault = raw.globalDefault as ModelStore['globalDefault'];
  return out;
}

function loadStore(): ModelStore {
  if (typeof window === 'undefined') {
    return { user: [], recent: [], variant: {} };
  }
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) return sanitizeModelStore(JSON.parse(raw));
    const legacy = localStorage.getItem(LEGACY_STORE_KEY);
    if (legacy) {
      localStorage.removeItem(LEGACY_STORE_KEY);
      const store = sanitizeModelStore(JSON.parse(legacy));
      safeSetItem(STORE_KEY, JSON.stringify(store));
      return store;
    }
  } catch {
    // ignore
  }
  return { user: [], recent: [], variant: {} };
}

let _store: ModelStore = loadStore();
const _listeners = new Set<() => void>();

function getStore(): ModelStore {
  return _store;
}

function setStore(next: ModelStore) {
  const capped = {
    ...next,
    sessionModel: capSessionMap(next.sessionModel),
    sessionModelFallbackAt: capSessionMap(next.sessionModelFallbackAt),
    sessionAgentName: capSessionMap(next.sessionAgentName),
    projectAgentName: capSessionMap(next.projectAgentName),
  };
  _store = capped;
  // Shared never-throw write — degrades gracefully and reclaims quota from
  // disposable caches instead of throwing if the bucket is full.
  safeSetItem(STORE_KEY, JSON.stringify(capped));
  for (const fn of _listeners) fn();
}

// On an identity change the previous user's picks must not survive in memory:
// the next `setStore` would write them back to storage under the new user.
registerIdentityReset(() => {
  _store = { user: [], recent: [], variant: {} };
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(STORE_KEY);
      localStorage.removeItem(LEGACY_STORE_KEY);
    }
  } catch {
    // Storage-blocked context: the in-memory reset above is what matters.
  }
  for (const fn of _listeners) fn();
});

function subscribe(fn: () => void) {
  _listeners.add(fn);
  return () => _listeners.delete(fn);
}

/** Copy-map / set-or-delete: the one body of every per-session map setter. */
function mapEntry<V>(map: Record<string, V> | undefined, key: string, value: V | undefined): Record<string, V> {
  const next = { ...(map ?? {}) };
  if (value !== undefined) next[key] = value;
  else delete next[key];
  return next;
}

/** The one body of the explicit "make this my default everywhere" write; both entry points call it. */
function clearPerSessionSelections(model: ModelKey | undefined): ModelStore {
  // When setting a new global default, clear ALL per-agent and per-session
  // selections so the global default takes effect everywhere immediately.
  // Without this, stale per-agent/per-session data from previous interactions
  // would override the user's explicit setup choice.
  return {
    ...getStore(),
    globalDefault: model,
    selectedModel: {},
    sessionModel: {},
    sessionModelFallbackAt: {},
  };
}

/**
 * Non-hook API to SEED the global-default display cache from the server's
 * account default (useModelDefaults). Always reflects the server value (it's the
 * source of truth) but, unlike setGlobalDefaultModel, does NOT clear the user's
 * explicit per-agent / per-session picks — this is passive hydration, not an
 * explicit "make this my default everywhere" action. No-ops when unchanged.
 */
export function seedGlobalDefaultFromServer(model: ModelKey | undefined): void {
  const s = getStore();
  const same =
    (!s.globalDefault && !model) ||
    (!!s.globalDefault &&
      !!model &&
      s.globalDefault.providerID === model.providerID &&
      s.globalDefault.modelID === model.modelID);
  if (same) return;
  setStore({ ...s, globalDefault: model });
}

/**
 * Non-hook API to explicitly set the global default model.
 * Use when the user explicitly picks a model as their account default.
 * Clears per-agent/per-session selections so the new default takes effect everywhere.
 */
export function setGlobalDefaultModel(model: ModelKey | undefined): void {
  setStore(clearPerSessionSelections(model));
}

/**
 * Non-hook API: the agent the next new composer of `projectId` opens on (the
 * same per-workspace pick a choice in a new composer writes). The agent rail
 * sets it when a person picks an agent; `undefined` clears it.
 */
export function setWorkspaceAgentPick(projectId: string, name: string | undefined): void {
  const s = getStore();
  if (s.projectAgentName?.[projectId] === name) return;
  setStore({ ...s, projectAgentName: mapEntry(s.projectAgentName, projectId, name ? name : undefined) });
}

/** @deprecated Use `setWorkspaceAgentPick`. Kept permanently. */
export const setProjectAgentPick = setWorkspaceAgentPick;

// The default-visibility rule is framework-free (`createModelVisibility`), so
// every host resolves the picker's default view identically.
export { computeLatestSet, hasUsableModel, isDefaultVisible } from '../core/models/model-visibility';

// ============================================================================
// Hook
// ============================================================================

export function useModelStore(
  allModels: FlatModel[],
  opts?: {
    connectedProviderIds?: Set<string>;
    // Free tier (no active paid sub): hides every Kortix managed model.
    freeTier?: boolean;
    /**
     * Canonical universe used to resolve default/heuristic visibility (the
     * "latest per family" set and each model's `releaseDate` lookup).
     * Defaults to `allModels`.
     *
     * `isVisible` must NOT be a function of which (possibly narrowed) array
     * a given call site happens to pass as `allModels` — different surfaces
     * (session picker vs. Settings > Models vs. command palette) otherwise
     * compute a different `latestSet`/`modelByKey` for the SAME model key,
     * so the same model can silently resolve to a different default
     * visibility (and therefore a different persisted 'show' write) on one
     * surface vs. another. Pass the full gateway catalog here from every
     * call site so default resolution is identical everywhere; `allModels`
     * keeps its existing meaning (what's actually rendered/iterated).
     */
    catalogModels?: FlatModel[];
  },
) {
  const store = useSyncExternalStore(subscribe, getStore, getStore);
  const connectedProviderIds = opts?.connectedProviderIds;
  const freeTier = opts?.freeTier ?? false;
  const catalogModels = opts?.catalogModels ?? allModels;

  // Compute latest set (for `isLatest`; `createModelVisibility` derives its own).
  const latestSet = useMemo(() => computeLatestSet(catalogModels), [catalogModels]);

  // Check if a model is visible — the framework-free rule, fed this store's pins.
  const isVisible = useMemo(
    () =>
      createModelVisibility({
        catalogModels,
        pins: store.user,
        connectedProviderIds,
        freeTier,
      }),
    [catalogModels, store.user, connectedProviderIds, freeTier],
  );

  // Check if a model is in the latest set
  const isLatest = useCallback(
    (model: ModelKey): boolean => {
      return latestSet.has(`${model.providerID}:${model.modelID}`);
    },
    [latestSet],
  );

  // Set visibility for a model
  const setVisibility = useCallback((model: ModelKey, show: boolean) => {
    const s = getStore();
    const index = s.user.findIndex(
      (x) => x.modelID === model.modelID && x.providerID === model.providerID,
    );
    const next = [...s.user];
    if (index >= 0) {
      next[index] = { ...next[index], visibility: show ? 'show' : 'hide' };
    } else {
      next.push({ ...model, visibility: show ? 'show' : 'hide' });
    }
    setStore({ ...s, user: next });
  }, []);

  // Clear every visibility override so all models revert to their default
  // (shown). Leaves recent/variant/selection state untouched.
  const resetVisibility = useCallback(() => {
    const s = getStore();
    if (s.user.length === 0) return;
    setStore({ ...s, user: [] });
  }, []);

  // Favorites: the picker's starred models, per browser like the rest of this store.
  const favoriteKeys = useMemo(
    () => new Set((store.favorites ?? []).map((m) => `${m.providerID}:${m.modelID}`)),
    [store.favorites],
  );

  const isFavorite = useCallback(
    (model: ModelKey): boolean => favoriteKeys.has(`${model.providerID}:${model.modelID}`),
    [favoriteKeys],
  );

  const setFavorite = useCallback((model: ModelKey, on: boolean) => {
    const s = getStore();
    const same = (m: ModelKey) => m.providerID === model.providerID && m.modelID === model.modelID;
    const current = s.favorites ?? [];
    if (current.some(same) === on) return;
    const next = on
      ? [...current, { providerID: model.providerID, modelID: model.modelID }]
      : current.filter((m) => !same(m));
    setStore({ ...s, favorites: next });
  }, []);

  // Recent models
  const recentModels = useMemo(() => store.recent, [store.recent]);

  const pushRecent = useCallback((model: ModelKey) => {
    const s = getStore();
    const key = (m: ModelKey) => m.providerID + m.modelID;
    const existing = s.recent.filter((r) => key(r) !== key(model));
    const next = [model, ...existing].slice(0, 5);
    setStore({ ...s, recent: next });
  }, []);

  // Variant persistence
  const getVariant = useCallback(
    (model: ModelKey): string | undefined => {
      return store.variant[`${model.providerID}/${model.modelID}`];
    },
    [store.variant],
  );

  const setVariant = useCallback((model: ModelKey, value: string | undefined) => {
    const s = getStore();
    const k = `${model.providerID}/${model.modelID}`;
    setStore({ ...s, variant: { ...s.variant, [k]: value } });
  }, []);

  // Per-agent persisted model selection
  const getSelectedModel = useCallback(
    (agentName: string): ModelKey | undefined => {
      return store.selectedModel?.[agentName];
    },
    [store.selectedModel],
  );

  const setSelectedModel = useCallback((agentName: string, model: ModelKey | undefined) => {
    const s = getStore();
    setStore({ ...s, selectedModel: mapEntry(s.selectedModel, agentName, model) });
  }, []);

  // Per-session agent name selection
  const getSessionAgentName = useCallback(
    (sessionId: string): string | undefined => store.sessionAgentName?.[sessionId],
    [store.sessionAgentName],
  );

  const setSessionAgentName = useCallback((sessionId: string, name: string | undefined) => {
    const s = getStore();
    // Read-then-write idempotency guard: `setSessionAgentName` writes to a
    // `useSyncExternalStore`-backed store whose snapshot identity changes on
    // every write. Without this guard, any render/effect path that re-fires the
    // setter with the SAME value drives an infinite render loop (React #185,
    // "Maximum update depth exceeded"). The loop was reported by Better Stack
    // as `Object.setSessionAgentName` on the co-worker session page (pattern
    // 351da943…). See `shouldSetSessionAgentName` for the rationale.
    const current = s.sessionAgentName?.[sessionId];
    if (!shouldSetSessionAgentName(current, name)) return;
    // `''` and `undefined` are the same clear intent (see the guard above).
    setStore({ ...s, sessionAgentName: mapEntry(s.sessionAgentName, sessionId, name ? name : undefined) });
  }, []);

  // Globally last-used agent — fallback for dashboard (no sessionId) and a seed
  // for brand-new sessions. Written alongside the per-session slot so that
  // picking an agent anywhere sticks as the "last used" default.
  const lastAgentName = useMemo(() => store.lastAgentName, [store.lastAgentName]);

  const setLastAgentName = useCallback((name: string | undefined) => {
    const s = getStore();
    if (s.lastAgentName === name) return;
    setStore({ ...s, lastAgentName: name });
  }, []);

  // The agent last picked in a new composer of a workspace: seeds the next one.
  const getProjectAgentName = useCallback(
    (projectId: string): string | undefined => store.projectAgentName?.[projectId],
    [store.projectAgentName],
  );

  const setProjectAgentName = useCallback((projectId: string, name: string | undefined) => {
    const s = getStore();
    if (s.projectAgentName?.[projectId] === name) return;
    setStore({ ...s, projectAgentName: mapEntry(s.projectAgentName, projectId, name ? name : undefined) });
  }, []);

  // Per-session model selection (survives reload — user's explicit choice for this session)
  const getSessionModel = useCallback(
    (sessionId: string): ModelKey | undefined => store.sessionModel?.[sessionId],
    [store.sessionModel],
  );

  const getSessionModelFallbackAt = useCallback(
    (sessionId: string): number | undefined => store.sessionModelFallbackAt?.[sessionId],
    [store.sessionModelFallbackAt],
  );

  /** `fallbackAtMs`: the `atMs` of the fallback switch the composer showed when this pick was made, if any. */
  const setSessionModel = useCallback((sessionId: string, model: ModelKey | undefined, fallbackAtMs?: number) => {
    const s = getStore();
    const stamp = model && fallbackAtMs !== undefined ? fallbackAtMs : undefined;
    setStore({ ...s, sessionModel: mapEntry(s.sessionModel, sessionId, model), sessionModelFallbackAt: mapEntry(s.sessionModelFallbackAt, sessionId, stamp) });
  }, []);

  // Global default model (set during onboarding setup wizard)
  const globalDefault = useMemo(() => store.globalDefault, [store.globalDefault]);

  const setGlobalDefault = useCallback((model: ModelKey | undefined) => {
    setStore(clearPerSessionSelections(model));
  }, []);

  return {
    isVisible,
    isLatest,
    setVisibility,
    resetVisibility,
    recent: recentModels,
    pushRecent,
    isFavorite,
    setFavorite,
    getVariant,
    setVariant,
    getSelectedModel,
    setSelectedModel,
    getSessionAgentName,
    setSessionAgentName,
    lastAgentName,
    setLastAgentName,
    getProjectAgentName,
    setProjectAgentName,
    getSessionModel,
    getSessionModelFallbackAt,
    setSessionModel,
    globalDefault,
    setGlobalDefault,
    /** All user visibility preferences (for manage models dialog) */
    userPrefs: store.user,
  };
}
