import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';

/**
 * EU data boundary: one switch per account. While `boundary` is `'eu'`, every
 * feature that would send the account's data outside the EU answers 403 with a
 * {@link DataBoundaryRefusal} body. AI models stay usable: where their data
 * goes depends on the provider's setup (the `models` part's `detail`).
 */
export type DataBoundary = 'eu';

/**
 * A feature a data boundary refuses. Clients may branch on it. AI models are
 * never refused: the `models` part is `depends` while the boundary is on.
 */
export type DataBoundaryFeature =
  | 'dictation'
  | 'sandbox_region'
  | 'sandbox_provider'
  | 'connectors'
  | 'channels'
  | 'web_search'
  | 'push_notifications';

export interface DataBoundaryPart {
  id: 'hosting' | 'workspace_config' | 'sandboxes' | 'models' | 'dictation' | 'connectors' | 'channels' | 'web_search' | 'push_notifications';
  name: string;
  /**
   * `in_eu`: runs in the EU. `blocked`: refused while the boundary is on.
   * `open`: still outside the EU. `depends`: allowed while the boundary is on;
   * where the data goes depends on how it is set up (AI models). `detail` says how.
   */
  state: 'in_eu' | 'blocked' | 'open' | 'depends';
  detail: string;
}

export interface DataBoundaryBlocker {
  id: 'files_region' | 'channel' | 'connector' | 'sandbox';
  message: string;
  /**
   * How many items the blocker covers, when it covers several: the sessions
   * of a `sandbox` blocker. {@link deleteDataBoundarySessions} clears it.
   */
  count?: number;
}

export interface DataBoundaryStatus {
  /** `'eu'` while the account keeps its data in the EU; null = no boundary. */
  boundary: DataBoundary | null;
  /** True when the boundary is on and no part is `open`. A `depends` part is the customer's setup. */
  complete: boolean;
  parts: DataBoundaryPart[];
  /** What must go before the boundary can turn on. Empty while it is on. */
  blockers: DataBoundaryBlocker[];
  /** True when the caller may turn the boundary on or off (account.write). */
  can_change: boolean;
}

/** The 403 body of a feature the boundary refused. */
export interface DataBoundaryRefusal {
  error: string;
  code: 'data_boundary';
  boundary: DataBoundary;
  feature: DataBoundaryFeature;
}

/**
 * The account's data boundary, where each part of its data is, and what
 * blocks turning it on. `accountId` may also be a workspace id: the API maps
 * it to the workspace's account. `showErrors: false` reads it quietly (a
 * notice that only shows when the boundary is on), without the host's error toast.
 */
export async function getAccountDataBoundary(accountId: string, options: { showErrors?: boolean } = {}) {
  return unwrap(await backendApi.get<DataBoundaryStatus>(
    `/accounts/${accountId}/data-boundary`,
    options.showErrors === false ? { showErrors: false } : undefined,
  ));
}

/**
 * Turn the boundary on (`'eu'`) or off (`null`). Needs account.write (owners
 * and admins by default). Turning it on rejects with status 409
 * `data_boundary_blocked` while the account still has Files outside the EU, a
 * connected chat channel, or a Composio or Pipedream connection; the body
 * lists them as `blockers`.
 */
export async function setAccountDataBoundary(accountId: string, boundary: DataBoundary | null) {
  return unwrap(
    await backendApi.patch<DataBoundaryStatus>(`/accounts/${accountId}/data-boundary`, { boundary }, { showErrors: false }),
  );
}

/** The answer of {@link deleteDataBoundarySessions}. */
export interface DataBoundaryDeleteResult {
  /** Sessions deleted. Each stays restorable until its `restore_until` (30 days). */
  deleted: number;
  /** Sessions the caller may not delete: neither their owner nor a workspace manager. */
  not_allowed: number;
  /** Sessions whose delete failed; a retry may delete them. */
  failed: number;
  /** The boundary status after the delete. */
  status: DataBoundaryStatus;
}

/**
 * Delete every session whose sandbox keeps the account's data outside the EU:
 * the `sandbox` blocker. Each goes through the normal session
 * delete: its sandbox is removed, running work stops, and the session stays
 * restorable for 30 days. A restore boots a fresh sandbox. Needs account.write
 * and a person's credential, like the switch; a session is deleted only when the
 * caller may delete it.
 */
export async function deleteDataBoundarySessions(accountId: string) {
  return unwrap(
    await backendApi.post<DataBoundaryDeleteResult>(`/accounts/${accountId}/data-boundary/delete-sessions`, {}, { showErrors: false }),
  );
}

/** True when `body` is the 403 answer of a feature the data boundary refused. */
export function isDataBoundaryRefusal(body: unknown): body is DataBoundaryRefusal {
  return typeof body === 'object' && body !== null && (body as { code?: unknown }).code === 'data_boundary';
}
