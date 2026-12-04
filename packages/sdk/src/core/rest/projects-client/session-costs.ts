import { backendApi } from '../../http/api-client';
import { sendChecked } from '../../http/transport';
import { platformConfig } from '../../http/config';
import { querySuffix } from '../../http/url';
import type { ProjectSessionStatus } from './sessions';
import { unwrap } from './shared';

export type SessionCostOwnerType = 'user' | 'service_account' | 'unknown';

export interface SessionCostSummary {
  session_id: string;
  project_id: string;
  project_name: string;
  owner_id: string | null;
  owner_type: SessionCostOwnerType | null;
  owner_name: string | null;
  owner_email: string | null;
  status: ProjectSessionStatus;
  created_at: string;
  updated_at: string;
  last_activity_at: string | null;
  /** LLM charges debited from the Kortix wallet. Excludes provider-side BYOK spend. */
  llm_cost: number;
  /**
   * Alias of `llm_cost`, retained for the additive payee breakdown.
   */
  llm_kortix_cost: number;
  /**
   * Provider-side BYOK spend. Excluded from `llm_cost` and `total_cost`.
   * Always 0 for Kortix-managed traffic, where the upstream price is Kortix's
   * wholesale cost rather than yours.
   */
  llm_provider_cost: number;
  compute_cost: number;
  total_cost: number;
  request_count: number;
  error_count: number;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cache_write_tokens: number;
  model_count: number;
  compute_seconds: number;
}

export interface SessionCostModelUsage {
  provider: string;
  model: string;
  request_count: number;
  error_count: number;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cache_write_tokens: number;
  cost: number;
  last_at: string;
}

export interface SessionCostLlmLedgerEntry {
  kind: 'llm';
  id: string;
  occurred_at: string;
  cost: number;
  provider: string;
  model: string;
  request_id: string;
  status: number;
  ok: boolean;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cache_write_tokens: number;
  /** True when another workspace paid for this row: the request ran before the
   *  session's project moved to this workspace. Absent from an older API. */
  billed_elsewhere?: boolean;
}

export interface SessionCostComputeLedgerEntry {
  kind: 'compute';
  id: string;
  started_at: string;
  ended_at: string | null;
  billed_through_at: string;
  cost: number;
  provider: string;
  state: string;
  compute_seconds: number;
  cpu_cores: number;
  memory_gb: number;
  disk_gb: number;
  gpu_count: number;
  /** True when another workspace paid for this row (see the LLM entry). */
  billed_elsewhere?: boolean;
}

export type SessionCostLedgerEntry =
  | SessionCostLlmLedgerEntry
  | SessionCostComputeLedgerEntry;

export interface SessionCostDetail extends SessionCostSummary {
  model_usage: SessionCostModelUsage[];
  ledger_entries: SessionCostLedgerEntry[];
  /** The part of `total_cost` another workspace paid for: the session ran
   *  before its project moved here. 0 when it all billed here. Absent from an
   *  older API. */
  billed_elsewhere_cost?: number;
}

export interface SessionCostReconciliation {
  llm_cost: number;
  compute_cost: number;
  total_cost: number;
  request_count: number;
  compute_window_count: number;
  compute_seconds: number;
}

export interface SessionCostsPage {
  sessions: SessionCostSummary[];
  total: number;
  limit: number;
  offset: number;
  next_offset: number | null;
  reconciliation: SessionCostReconciliation;
}

/**
 * Shared half-open [from, to) date window, mirroring `CostWindow` /
 * `parseCostWindow` on the API (`apps/api/src/shared/cost-window.ts`). Both
 * bounds are ISO-8601 UTC instants. Omitting both defaults server-side to the
 * trailing 30 days — the client never guesses that default itself.
 */
export interface CostWindowOptions {
  from?: string;
  to?: string;
}

/**
 * The three sorts `GET /usage/session-costs` accepts (`SESSION_COST_SORTS` in
 * `apps/api/src/router/routes/usage.ts`). A session page has no project name
 * to sort on, so `name_asc` is deliberately excluded here.
 */
export type SessionCostSort = 'total_desc' | 'total_asc' | 'recent';

/**
 * The four sorts `GET /usage/cost-by-project` accepts (`PROJECT_COST_SORTS`
 * in the same route file) — every `SessionCostSort` plus `name_asc`, since a
 * project rollup row has a name to sort on.
 *
 * @deprecated Use `WorkspaceCostSort`. Kept permanently.
 */
export type ProjectCostSort = SessionCostSort | 'name_asc';

/** The workspace name of {@link ProjectCostSort}: the same type. */
export type WorkspaceCostSort = ProjectCostSort;

export interface ListSessionCostsOptions extends CostWindowOptions {
  accountId?: string;
  projectId?: string;
  /** Filter to sessions owned by this user/service-account id. */
  ownerId?: string;
  sort?: SessionCostSort;
  limit?: number;
  offset?: number;
}

export interface GetSessionCostRecordOptions {
  accountId?: string;
  projectId?: string;
}

function appendScopeOptions(
  query: URLSearchParams,
  options: GetSessionCostRecordOptions,
): void {
  if (options.accountId) query.set('account_id', options.accountId);
  if (options.projectId) query.set('project_id', options.projectId);
}

function appendWindow(query: URLSearchParams, options: CostWindowOptions): void {
  if (options.from) query.set('from', options.from);
  if (options.to) query.set('to', options.to);
}

export async function listSessionCosts(
  options: ListSessionCostsOptions = {},
): Promise<SessionCostsPage> {
  const query = new URLSearchParams();
  appendScopeOptions(query, options);
  if (options.ownerId) query.set('owner_id', options.ownerId);
  appendWindow(query, options);
  if (options.sort) query.set('sort', options.sort);
  if (options.limit != null) query.set('limit', String(options.limit));
  if (options.offset != null) query.set('offset', String(options.offset));
  return unwrap(await backendApi.get<SessionCostsPage>(`/usage/session-costs${querySuffix(query)}`));
}

export async function getSessionCostRecord(
  sessionId: string,
  options: GetSessionCostRecordOptions = {},
): Promise<SessionCostDetail> {
  const query = new URLSearchParams();
  appendScopeOptions(query, options);
  return unwrap(
    await backendApi.get<SessionCostDetail>(
      `/usage/session-costs/${encodeURIComponent(sessionId)}${querySuffix(query)}`,
    ),
  );
}

// ── Project rollup — GET /usage/cost-by-project ────────────────────────────
// Mirrors `ProjectCostRow` / `ProjectCostPage` in
// `apps/api/src/shared/cost-rollups.ts` field for field. There is no
// `unassigned` field on this response — compute/LLM spend the API cannot
// attribute to any project is folded into the account-wide totals returned
// by `getCostSummary` below, never surfaced as a synthetic row here.

/** @deprecated Use `WorkspaceCostRow`. Kept permanently. */
export interface ProjectCostRow {
  project_id: string;
  project_name: string;
  session_count: number;
  llm_cost: number;
  /**
   * Alias of `llm_cost`, retained for the additive payee breakdown.
   */
  llm_kortix_cost: number;
  /**
   * Provider-side BYOK spend. Excluded from `llm_cost` and `total_cost`.
   * Always 0 for Kortix-managed traffic, where the upstream price is Kortix's
   * wholesale cost rather than yours.
   */
  llm_provider_cost: number;
  compute_cost: number;
  /**
   * Volume storage charged to the project: its Files folders and its sessions'
   * /workspace volumes, in USD (1 credit = $0.01). Included in `total_cost`.
   * Absent from an API older than this field.
   */
  storage_cost?: number;
  /** GiB-hours of volume storage behind `storage_cost`. Absent from an older API. */
  storage_gib_hours?: number;
  total_cost: number;
  last_activity_at: string | null;
  /** True when the project now lives in another workspace; `project_name` is
   *  then "Moved to another workspace". Absent from an older API. */
  moved?: boolean;
}

/** The workspace name of {@link ProjectCostRow}: the same type. */
export type WorkspaceCostRow = ProjectCostRow;

/** @deprecated Use `WorkspaceCostPage`. Kept permanently. */
export interface ProjectCostPage {
  projects: ProjectCostRow[];
  total: number;
  limit: number;
  offset: number;
  next_offset: number | null;
}

/** The workspace name of {@link ProjectCostPage}: the same type. */
export type WorkspaceCostPage = ProjectCostPage;

/** @deprecated Use `ListCostByWorkspaceOptions`. Kept permanently. */
export interface ListCostByProjectOptions extends CostWindowOptions {
  accountId?: string;
  /** One member (user id): only LLM and compute spend they started. Storage is left out. */
  memberId?: string;
  sort?: ProjectCostSort;
  limit?: number;
  offset?: number;
}

/** The workspace name of {@link ListCostByProjectOptions}: the same type. */
export type ListCostByWorkspaceOptions = ListCostByProjectOptions;

export async function listCostByWorkspace(
  options: ListCostByProjectOptions = {},
): Promise<ProjectCostPage> {
  const query = new URLSearchParams();
  if (options.accountId) query.set('account_id', options.accountId);
  if (options.memberId) query.set('member_id', options.memberId);
  appendWindow(query, options);
  if (options.sort) query.set('sort', options.sort);
  if (options.limit != null) query.set('limit', String(options.limit));
  if (options.offset != null) query.set('offset', String(options.offset));
  return unwrap(await backendApi.get<ProjectCostPage>(`/usage/cost-by-project${querySuffix(query)}`));
}

/** @deprecated Use `listCostByWorkspace`. Kept permanently. */
export const listCostByProject = listCostByWorkspace;

// ── Spend summary — GET /usage/cost-summary ─────────────────────────────────
// Mirrors `CostSummaryTotals` / `CostSeriesPoint` / `CostModelRow` /
// `CostSummary` in `apps/api/src/shared/cost-rollups.ts` field for field.

export interface CostSummaryTotals {
  llm_cost: number;
  /**
   * Alias of `llm_cost`, retained for the additive payee breakdown.
   */
  llm_kortix_cost: number;
  /**
   * Provider-side BYOK spend. Excluded from `llm_cost` and `total_cost`.
   * Always 0 for Kortix-managed traffic, where the upstream price is Kortix's
   * wholesale cost rather than yours.
   */
  llm_provider_cost: number;
  compute_cost: number;
  /**
   * Volume storage charged in the window, in USD. Included in `total_cost`.
   * Covers the account's Files folders outside any project at account scope.
   * Absent from an API older than this field.
   */
  storage_cost?: number;
  total_cost: number;
  request_count: number;
  compute_seconds: number;
  /** GiB-hours of volume storage behind `storage_cost`. Absent from an older API. */
  storage_gib_hours?: number;
  session_count: number;
  project_count: number;
}

export interface CostSeriesPoint {
  day: string;
  llm_cost: number;
  compute_cost: number;
  /** Volume storage charged for the UTC day. Absent from an older API. */
  storage_cost?: number;
  total_cost: number;
}

export interface CostModelRow {
  provider: string;
  model: string;
  cost: number;
  request_count: number;
}

/** One model's LLM spend on one UTC day. Only days with spend are listed. */
export interface CostModelDayPoint {
  day: string;
  provider: string;
  model: string;
  cost: number;
}

/**
 * One member's LLM and compute spend in the window. `user_id` is null for
 * spend no person started (a trigger, an API key, a system task).
 */
export interface CostMemberRow {
  user_id: string | null;
  /** Display name, else email; null for unattributed spend or an unknown user. */
  name: string | null;
  cost: number;
}

/** One member's LLM and compute spend on one UTC day. Only days with spend are listed. */
export interface CostMemberDayPoint {
  day: string;
  user_id: string | null;
  cost: number;
}

export interface CostSummary {
  totals: CostSummaryTotals;
  previous: { total_cost: number };
  series: CostSeriesPoint[];
  models: CostModelRow[];
  /**
   * Daily spend of each model in `models` (the top ten), for a by-model chart.
   * Absent from an API older than this field.
   */
  model_series?: CostModelDayPoint[];
  /** The ten members with the most spend, most first. Absent from an older API. */
  members?: CostMemberRow[];
  /** Daily spend of each member in `members`. Absent from an older API. */
  member_series?: CostMemberDayPoint[];
}

export interface GetCostSummaryOptions extends CostWindowOptions {
  accountId?: string;
  projectId?: string;
  sessionId?: string;
  /** One member (user id): only LLM and compute spend they started. Storage is left out. */
  memberId?: string;
}

export async function getCostSummary(
  options: GetCostSummaryOptions = {},
): Promise<CostSummary> {
  const query = new URLSearchParams();
  appendScopeOptions(query, options);
  if (options.sessionId) query.set('session_id', options.sessionId);
  if (options.memberId) query.set('member_id', options.memberId);
  appendWindow(query, options);
  return unwrap(await backendApi.get<CostSummary>(`/usage/cost-summary${querySuffix(query)}`));
}

// ── CSV export ────────────────────────────────────────────────────────────
// `GET /usage/cost-by-project` and `GET /usage/session-costs` (format=csv)
// both require a Bearer token — combinedAuth has no query-token fallback for
// these routes (see `apps/api/src/middleware/auth.ts`: the ?token= fallback
// is reserved for the legacy /provision-stream EventSource path only, with an
// explicit warning against extending it — it "leaks bearer material into
// URLs, logs, history, and Referer headers"). So a bare `<a href>` or
// `window.open()` against a `costExportUrl()` result 401s.
//
// `fetchCostExportCsv` below owns the whole authenticated flow — attach the
// token, fetch, return a Blob — the same pattern `fetchProjectArchive` in
// `./files.ts` already uses for the project-archive download (both go
// through `sendChecked()`: bearer, deadline, one 401 replay, `ApiError`). `costExportUrl` stays exported alongside it as the
// pure URL builder, for a caller that wants the URL without immediately
// fetching it (e.g. to hand to a different authenticated transport, or to
// display/copy) — removing it now would break the export this task already
// published.

/** Options accepted by `costExportUrl('projects', …)` / `fetchCostExportCsv('projects', …)`.
 *  `projectId` narrows a project-scoped export; `ownerId` belongs to sessions.
 *
 * @deprecated Use `WorkspaceCostExportOptions`. Kept permanently.
 */
export interface ProjectCostExportOptions extends CostWindowOptions {
  accountId?: string;
  projectId?: string;
  sort?: ProjectCostSort;
}

/** The workspace name of {@link ProjectCostExportOptions}: the same type. */
export type WorkspaceCostExportOptions = ProjectCostExportOptions;

/** Options accepted by `costExportUrl('sessions', …)` / `fetchCostExportCsv('sessions', …)`.
 *  `sort` is `SessionCostSort`, not `ProjectCostSort` — `name_asc` is only
 *  valid on the project rollup (SESSION_COST_SORTS excludes it on the API,
 *  so passing it here would compile before this fix and 400 at request time). */
export interface SessionCostExportOptions extends CostWindowOptions {
  accountId?: string;
  projectId?: string;
  ownerId?: string;
  sort?: SessionCostSort;
}

/** Convenience union of the two kind-specific option shapes above. Kept as
 *  its own exported name (rather than removed) because `costExportUrl` was
 *  already published with a single flat `CostExportOptions` parameter type;
 *  the discriminated overloads below are what actually enforces the
 *  per-`kind` field set now — this union just lets a caller hold "whichever
 *  export options" without picking a kind up front. */
export type CostExportOptions = ProjectCostExportOptions | SessionCostExportOptions;

/** Pure URL builder — never calls `fetch`. See the section comment above for
 *  why a bare `<a href>`/`window.open()` against this URL 401s, and why
 *  `fetchCostExportCsv` (not this) is the function that actually downloads. */
export function costExportUrl(kind: 'projects', options?: ProjectCostExportOptions): string;
export function costExportUrl(kind: 'sessions', options?: SessionCostExportOptions): string;
export function costExportUrl(
  kind: 'projects' | 'sessions',
  options: ProjectCostExportOptions | SessionCostExportOptions = {},
): string {
  const query = new URLSearchParams();
  if (options.accountId) query.set('account_id', options.accountId);
  if (options.projectId) query.set('project_id', options.projectId);
  if (kind === 'sessions') {
    const sessionOptions = options as SessionCostExportOptions;
    if (sessionOptions.ownerId) query.set('owner_id', sessionOptions.ownerId);
  }
  appendWindow(query, options);
  if (options.sort) query.set('sort', options.sort);
  query.set('format', 'csv');
  const path = kind === 'projects' ? '/usage/cost-by-project' : '/usage/session-costs';
  return `${platformConfig().backendUrl || ''}${path}?${query}`;
}

export interface CostExportResult {
  blob: Blob;
  /** Parsed `x-kortix-row-cap` response header — `CSV_ROW_CAP` in
   *  `apps/api/src/shared/cost-csv.ts` — or `null` when the header is absent
   *  or unparseable. Both CSV export routes always set it, but the header is
   *  not part of either route's JSON response schema, so a caller needing to
   *  warn "your finance export was capped at N rows" can only get this
   *  number from here, not from the CSV body itself. */
  rowCap: number | null;
}

/**
 * Fetch a CSV export as a `Blob`, owning the whole authenticated flow —
 * mirrors `fetchProjectArchive` in `./files.ts`: sends through `sendChecked()`
 * (bearer, deadline, one 401 replay) and throws an `ApiError` with the status
 * and the response body on a non-OK response.
 */
export function fetchCostExportCsv(
  kind: 'projects',
  options?: ProjectCostExportOptions,
): Promise<CostExportResult>;
export function fetchCostExportCsv(
  kind: 'sessions',
  options?: SessionCostExportOptions,
): Promise<CostExportResult>;
export async function fetchCostExportCsv(
  kind: 'projects' | 'sessions',
  options: ProjectCostExportOptions | SessionCostExportOptions = {},
): Promise<CostExportResult> {
  // Delegates to costExportUrl for the URL itself — kind is narrowed to a
  // literal in each branch, which is what lets the two-overload function be
  // called at all (an overloaded function can't be called with a
  // non-narrowed 'projects' | 'sessions' variable directly). This also
  // guarantees the fetched URL can never drift from what costExportUrl
  // builds and this file's costExportUrl tests already cover.
  const url =
    kind === 'projects'
      ? costExportUrl('projects', options as ProjectCostExportOptions)
      : costExportUrl('sessions', options as SessionCostExportOptions);

  const res = await sendChecked(url, { method: 'GET' }, { timeoutMs: 10 * 60_000 }, 'Failed to export CSV');

  const rowCapHeader = res.headers.get('x-kortix-row-cap');
  const parsedRowCap = rowCapHeader != null ? Number(rowCapHeader) : NaN;
  const blob = await res.blob();
  return { blob, rowCap: Number.isFinite(parsedRowCap) ? parsedRowCap : null };
}

/**
 * How many data rows a CSV body holds — records, not physical lines, and not
 * counting the header.
 *
 * `encodeField` (`apps/api/src/shared/cost-csv.ts`) quotes any value holding
 * CR, LF, a comma or a quote, and both `project_name` and `owner` are free
 * text the account's own users control. So a project named with an embedded
 * newline puts a real line break inside a quoted field, and splitting the
 * body on newlines counts that one row twice.
 *
 * Blank records are skipped, so a trailing newline never becomes a row.
 *
 * One shape is NOT handled: a body with an unterminated quote. Everything
 * after the opening quote is read as one field, so
 * `header\r\ns0,"never closed\r\ns1,…\r\ns2,…` counts 1 record, not 3.
 * `toCsv` always balances its quotes, so this is unreachable from either
 * export route; and the error direction is an undercount, which can only
 * suppress the row-cap warning, never raise a false one.
 */
export function countCsvDataRows(body: string): number {
  let records = 0;
  let inQuotes = false;
  let recordHasContent = false;

  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];

    if (inQuotes) {
      // `""` is the escape for a literal quote — consume both and stay inside
      // the field, otherwise the rest of the record is read as unquoted.
      if (char === '"' && body[index + 1] === '"') index += 1;
      else if (char === '"') inQuotes = false;
      recordHasContent = true;
      continue;
    }

    if (char === '"') {
      inQuotes = true;
      recordHasContent = true;
      continue;
    }

    if (char === '\r' || char === '\n') {
      if (char === '\r' && body[index + 1] === '\n') index += 1;
      if (recordHasContent) records += 1;
      recordHasContent = false;
      continue;
    }

    recordHasContent = true;
  }

  if (recordHasContent) records += 1;
  return Math.max(0, records - 1);
}

/**
 * Whether an export reached its row cap, so it may be missing rows.
 *
 * `rowCap` is the CAP VALUE the route reports on every response
 * (`x-kortix-row-cap` = `CSV_ROW_CAP`), not a truncation flag: a 3-row export
 * and a capped one carry the identical header. Truncation is only knowable by
 * comparing the rows actually present against that cap, which is why this
 * takes both.
 *
 * `>=` rather than `===` because the route queries at `limit: CSV_ROW_CAP` and
 * so cannot return more — but if that ever changes, over-reporting must warn
 * rather than fall silent.
 */
export function isCostExportCapped(rowCount: number, rowCap: number | null): boolean {
  if (rowCap === null || rowCap <= 0) return false;
  return rowCount >= rowCap;
}

export interface CostExportAnalysis extends CostExportResult {
  /** Data records in the CSV, header excluded (`countCsvDataRows`). */
  rowCount: number;
  /** `isCostExportCapped(rowCount, rowCap)`: the export may be truncated. */
  capped: boolean;
}

/** Reads the fetched CSV once to decide whether it was truncated, and hands
 *  back the same `Blob` for the download. */
export async function analyzeCostExport(result: CostExportResult): Promise<CostExportAnalysis> {
  const rowCount = countCsvDataRows(await result.blob.text());
  return { ...result, rowCount, capped: isCostExportCapped(rowCount, result.rowCap) };
}
