import { callOutput, runComposioAction } from './gateway-execution';
export { callOutput, runComposioAction } from './gateway-execution';
import { logger } from '../lib/logger';
import { config } from '../config';
import type { AgentGrant } from '@kortix/db';
import { KORTIX_CONNECTOR_SLUG, decideKortixOperation, decideListOnly } from '../iam/kortix-rules';
import { operationById } from '../shared/operation-registry';
import { APPROVAL_RERUN_RULE, heldCallRepeatInstructions, heldRunRule } from './approval-expiry';
import {
  APPROVAL_ENRICHERS,
  type ApprovalEnricher,
  enricherKey,
  type ResolvedPreview,
  resolveApprovalPreview,
} from './approval-enrichers';
import { buildArgsPreviewDetails, summarizeArgsPreview } from './args-preview';
import {
  emailChannelAttachmentArgs,
  findAttachmentRefs,
  redactInlineBytes,
  resolveAttachmentRefs,
} from './attachment-inline';
import type { ConnectorAttachmentStore } from './attachments';
import type { ChannelReadGate, ChannelReadInput } from './channel-read-scope';
import type { ChannelWriteGate } from './channel-write-scope';
import { COMPOSIO_UPSTREAM_UNAVAILABLE } from './composio';
import { createdDraftId, toResendEmailArgs } from './email-resend-args';
import {
  EMAIL_CHANNEL_CONNECTOR_SLUG,
  PHONE_CHANNEL_CONNECTOR_SLUG,
  SLACK_CHANNEL_CONNECTOR_SLUG,
  channelCatalog,
  undeclaredChannelArg,
  withChannelDefaults,
} from './channels';
import {
  type ExecResult,
  type ConnectorAuth,
  type FetchImpl,
  executeCall,
  paramHintsFromSchema,
  missingPathArg,
} from './call';
import { shapeSlackPostArgs, withSlackFooter, withoutSlackBlocks } from '../channels/slack/outgoing';
import type { SlackBlock } from '../channels/slack/answer-blocks';
import { isSlackBlockRejection } from '../channels/slack/agent-blocks';
import { configuredTimeoutMs, withTimeout } from '../shared/with-timeout';
import { invalidArgsReason, undeclaredArgReason } from './args-validate';
import { mayRunAccountless, runsAccountless, kortixAgentServiceForUrl, TOOLBOX_CONNECTOR_SLUG } from './kortix-agent/host';
import { TOOLBOX_RENAMED_TOOLS } from './kortix-agent/toolbox';
import { markTiming } from '../lib/server-timing';
/**
 * Connector gateway — the chokepoint every tool call goes through. Resolves the
 * connector + action, resolves the credential SERVER-SIDE, runs the call,
 * audits it. The sandbox never holds an app secret. Connectors are
 * project-wide visible (no per-connector member/agent scoping) — the only
 * access gate is the agent-side `[[agents]].connectors` grant, enforced at the
 * router before this is ever reached.
 *
 * Policy enforcement is layered:
 *   1. project-level [[policies]] (fully-qualified patterns) — admin guardrails
 *   2. connector-level [[connectors.policies]] (relative patterns) — connector-author rules
 *   3. risk-derived default (when `default_mode = risk`) or always_run (`allow_all`)
 *
 * Written against an injectable `GatewayDeps` so the full decision+execution
 * path is unit-tested with fakes (incl. a mocked third party). The HTTP router
 * (router.ts) wires real DB/secret deps. `enforcePolicies` exists for back-compat
 * with the original allow-all engine; production sets it true.
 */
import { type DefaultMode, type Policy, type PolicyAction, resolveEffectiveAction, resolveEffectiveRule } from './policy';
import { connectorRequestDigest } from './request-digest';
import type { ShareSubject } from './share';
import type { ActionBinding, Risk } from './types';
import type { ConnectionOwnerType } from '../projects/lib/connection-access';
import { SecretUndecryptableError } from '../secrets/undecryptable';

export interface GatewayConnector {
  connectorId: string;
  /** Legacy manifest secret name. The server resolves it through the connector boundary. */
  authSecret?: string | null;
  /** Non-secret concrete identity selected for this session. */
  connectionId?: string | null;
  connectionIsDefault?: boolean;
  connectionMetadata?: Record<string, unknown>;
  /**
   * Human-facing name + ownership of the resolved connection, carried through
   * so a successful call can echo WHICH account ran it (`CallResult.account`).
   * A transcript that never names the account cannot answer "whose mailbox
   * sent that" on read-back.
   */
  connectionLabel?: string | null;
  connectionOwnerType?: ConnectionOwnerType | null;
  slug: string;
  provider:
    | 'composio'
    | 'mcp'
    | 'openapi'
    | 'postman'
    | 'graphql'
    | 'http'
    | 'channel'
    | 'computer'
    /** A workspace App serving the connector contract: its actions are POST /kortix/actions/<name> on the App. */
    | 'app';
  /** An `app` connector's App slug; absent on every other kind. */
  app?: string | null;
  platform?: string | null;
  /** Computer connectors: the paired machine of the resolved account. Null
   *  when the machine was unpaired. */
  connectionTunnelId?: string | null;
  /** server / base_url / endpoint / url, per provider (null for some). */
  baseUrl: string | null;
  auth: ConnectorAuth;
  /** Static request headers declared on the connector (kortix.yaml `headers:`),
   *  sent on every call. Never secrets, and never able to override the auth
   *  header — executeCall merges them BEFORE the credential is attached.
   *  Optional (absent = none) so fixtures/callers needn't set it. */
  headers?: Record<string, string> | null;
  /** Whether this connector needs a credential at all (false = public/no-auth). */
  hasAuth: boolean;
  /** Always `shared` (one project credential) — `per_user` (each member's
   *  own) was removed 2026-07-05. Kept as a field for shape stability. */
  credentialMode: 'shared';
  enabled: boolean;
  /** Marked sensitive (email/files/secrets-bearing): reads gate too — every
   *  action defaults to require_approval unless an explicit policy opens it.
   *  Optional (absent = not sensitive) so fixtures/callers needn't set it. */
  sensitive?: boolean;
}

export interface GatewayAction {
  /** Full namespaced path (`slug.rel`). */
  path: string;
  /** Connector-relative path (what policies match). */
  relPath: string;
  inputSchema: Record<string, unknown> | null;
  risk: Risk;
  binding: ActionBinding;
}

export interface ExecutionRecord {
  accountId: string;
  projectId: string;
  connectorId: string | null;
  connectionId: string | null;
  actionPath: string;
  actingUserId: string;
  sessionId: string | null;
  status: 'ok' | 'error' | 'denied' | 'pending_approval';
  risk: Risk | null;
  /** SHA-256 of connector + action + exact execution arguments. */
  requestDigest?: string | null;
  resultSummary: Record<string, unknown> | null;
  /** Only on a new `pending_approval` row: the call input to hold, encrypted,
   *  for the approved run. Never part of `resultSummary`. */
  held?: HeldExecutionInput;
}

/** The call half of the held input. The caller half comes from the deps' principal. */
export interface HeldExecutionInput {
  connectorSlug: string;
  /** Connector-relative path. */
  actionPath: string;
  args: Record<string, unknown>;
  approvalContext: string | null;
  policySet: CallPolicySet | null;
}

export interface EmailSessionContext {
  inboxId?: string | null;
  threadId?: string | null;
  messageId?: string | null;
}

export interface EmailConnectorContext {
  inboxId: string;
}

export interface GatewayDeps {
  loadConnectorBySlug(projectId: string, slug: string): Promise<GatewayConnector | null>;
  /**
   * An `app` connector's action: POST /kortix/actions/<action> on the App with
   * `{ input, account: { label, credential } }`. The App answers the result as
   * JSON. Optional: absent = an app connector cannot run actions here.
   */
  callAppAction?(input: {
    projectId: string;
    app: string;
    action: string;
    args: Record<string, unknown>;
    account: { label: string | null; credential: string | null };
  }): Promise<ExecResult>;
  /**
   * Spec 2026-09-22 §2.5: the `X-Kortix-App-Authorization` value for a call
   * whose base URL is a Kortix App of THIS deployment in the caller's OWN
   * project — a ≤ 60 s signed assertion naming the calling session token.
   * Null for any other host. Optional: absent = never attach.
   */
  appAuthorizationFor?(input: {
    projectId: string;
    baseUrl: string;
    sessionId: string;
    tokenId: string;
  }): Promise<string | null>;
  /**
   * WHY `loadConnectorBySlug` answered null. That function collapses three
   * states into one null — no such row, a disabled row, and a row with no
   * usable connection for this session — and the gateway used to report all
   * three as `connector_not_found`. An agent told "not found" about a connector
   * it can see in `kortix connectors ls` cannot self-correct; one told
   * `connector_not_connected` can. Optional: deps without it keep the old
   * single reason.
   */
  explainMissingConnector?(
    projectId: string,
    slug: string,
  ): Promise<
    | 'connector_not_found'
    | 'connector_not_connected'
    | 'connector_not_shared'
    | 'connector_disabled'
    | 'account_required'
    | 'computer_unpaired'
  >;
  /**
   * The EU data boundary (accounts/data-boundary.ts): the refusal sentence
   * when the account keeps its data in the EU, else null. Composio runs in
   * the United States, so its calls are denied. Optional:
   * absent = no boundary.
   */
  connectorDataBoundaryRefusal?(accountId: string): Promise<string | null>;
  /**
   * v2 X7: the retired `computer` call argument named a machine. Resolves it
   * (an account label or the machine's tunnel id) to one of the caller's
   * reachable computer accounts on `slug`. `not_computer` when `slug` is not a
   * computer connector (the argument then belongs to that connector); null
   * when nothing the caller may use matches.
   */
  selectComputerAccount?(
    projectId: string,
    slug: string,
    selector: unknown,
  ): Promise<GatewayConnector | null | 'not_computer'>;
  /** `providerType` — the loaded connector's provider, when the caller has it
   *  in hand (the call path does), so the store skips its duplicate read of
   *  the `connectors` row. */
  loadAction(connectorId: string, relPath: string, providerType: string): Promise<GatewayAction | null>;
  /** Up to 3 action paths of the connector closest to `relPath`, for an `action_not_found` denial. */
  suggestActions?(connectorId: string, relPath: string, providerType: string): Promise<string[]>;
  /**
   * Resolve the credential value/binding for a connector. `userId=null` = shared;
   * set = that member's own. Receives the loaded connector so the resolver can
   * pick the credential source by provider (e.g. a channel connector's platform
   * install token) without re-querying.
   */
  resolveCredential(connector: GatewayConnector, userId: string | null): Promise<string | null>;
  /**
   * A Composio account whose sign-in started (its row holds a Composio
   * `session_id`) but whose account no finalize recorded. Asks Composio once
   * and records the account when Composio reports it active. Returns the
   * row's new metadata, or null when the account is not usable yet. Absent:
   * such an account answers `needs_auth` without asking.
   */
  completeComposioAuthorization?(input: {
    projectId: string;
    connector: GatewayConnector;
  }): Promise<Record<string, unknown> | null>;
  /** Email-originated sessions pin native Email channel calls to the inbound inbox/thread. */
  loadEmailSessionContext?(
    projectId: string,
    sessionId: string,
  ): Promise<EmailSessionContext | null>;
  /**
   * A session's Slack post binds its thread to that session, so a human reply
   * in the thread comes back to the session instead of spawning a new one.
   * Returns the binding state echoed to the agent as `thread_binding`.
   */
  bindSlackThread?(input: {
    projectId: string;
    sessionId: string;
    channel: string;
    threadTs: string;
  }): Promise<Record<string, unknown>>;
  /**
   * A session's reply landed in a Slack thread. When it is the thread of the
   * session's open Slack turn, the reply is that turn's answer: the turn
   * closes, and its end posts nothing more.
   */
  slackReplyPosted?(input: { sessionId: string; channel: string; threadTs: string; postedTs?: string | null }): Promise<unknown>;
  /**
   * The buttons a session's Slack reply carries when it goes into the thread
   * of the session's open Slack turn (it is that turn's answer); null otherwise.
   */
  slackTurnFooter?(input: { sessionId: string; channel: string; threadTs: string }): Promise<unknown[] | null>;
  /**
   * Display names for the authors of a Slack history or thread read, keyed by
   * Slack user id. The agent reads `user_name` beside each `user` id. Best
   * effort: absent, failing, or slow, the read is returned unchanged.
   */
  nameSlackUsers?(input: { projectId: string; token: string; userIds: string[] }): Promise<ReadonlyMap<string, string>>;
  /**
   * Keeps a Slack or Teams channel read inside the calling project's own
   * conversations (channel-read-scope.ts). Every project in a workspace or
   * tenant resolves the same platform token, so the token alone does not.
   * Absent = unconfined: production always wires it (db-deps.ts).
   */
  gateChannelRead?(input: ChannelReadInput): Promise<ChannelReadGate>;
  /**
   * Keeps a Slack write (post, edit, delete, reaction, join) out of other
   * projects' channels and threads, and a Telegram write of a chat's session
   * in that chat (channel-write-scope.ts): refused before the call, and a
   * Slack post that landed elsewhere is taken back after it.
   * Absent = unconfined: production always wires it (db-deps.ts).
   */
  gateChannelWrite?(input: ChannelReadInput): Promise<ChannelWriteGate>;
  /**
   * The author a session's Slack post shows: its agent's name and face
   * (channels/slack/persona.ts). Set here, after the argument check, so an
   * agent cannot post under another agent's name. Null: the app's own name.
   */
  slackAuthor?(input: { projectId: string; sessionId: string; token: string }): Promise<{ username: string; icon_url?: string } | null>;
  /** Email connections represent one installed email (Resend) inbox. */
  loadEmailConnectorContext?(
    projectId: string,
    connectorSlug: string,
  ): Promise<EmailConnectorContext | null>;
  /** Resolve the email (Resend) credential for the install that owns this inbox. */
  resolveEmailCredentialForInbox?(projectId: string, inboxId: string): Promise<string | null>;
  /**
   * The bearer token a `kortix_phone` call carries: the project, the number's
   * account (the selected one, else the project's default number) and the
   * calling session, signed (channels/phone/actions.ts). Null: no number.
   */
  phoneActionToken?(projectId: string, connectionId: string | null, sessionId: string | null): Promise<string | null>;
  /**
   * The Browser connector: the signed per-call Bearer that names the account the
   * gateway resolved, the calling session and the person
   * (kortix-agent/browser/call-token.ts). The in-process server reads the
   * account and the lease holder only from it.
   */
  browserCallToken?(input: {
    projectId: string;
    connectorId: string;
    connectionId: string | null;
    sessionId: string | null;
    userId: string | null;
  }): string | null;
  /**
   * The connector with no account resolved, for a Kortix agent-identity
   * connector's action that runs as no account (kortix-agent/host.ts
   * `runsAccountless`). Null: no such connector.
   */
  loadAccountlessConnector?(projectId: string, slug: string): Promise<GatewayConnector | null>;
  /** The account the call named (`--account`: a label or a connection id), when it named one. */
  requestedAccount?: string | null;
  /** Private attachment staging/claim lifecycle for native email actions. */
  attachmentStore?: ConnectorAttachmentStore;
  /** Connector-scoped policies (relative patterns over the connector's tool paths). */
  loadPolicies(connectorId: string): Promise<Policy[]>;
  /** One named policy set's rules (`connectors[].policy_sets`). `null` = the
   *  connector defines no such set: the call is blocked. A deps without this
   *  loader blocks every call that names a set. */
  loadPolicySet?(connectorId: string, name: string): Promise<Policy[] | null>;
  /** The rule set a call runs under once its account is known: an agent given
   *  accounts (`agent_connector_access`) runs each under its own set. */
  policySetForAccount?(slug: string, connectionId: string | null): CallPolicySet | null;
  /** Project-scoped policies (fully-qualified patterns over <slug>.<path>). */
  loadProjectPolicies?(projectId: string): Promise<Policy[]>;
  /** Project's policy.default_mode setting (risk | allow_all). Defaults to allow_all. */
  loadDefaultMode?(projectId: string): Promise<DefaultMode>;
  /** The calling session's trust (shared/session-trust.ts). Absent: every caller is a principal. */
  sessionTrust?(sessionId: string): Promise<'principal' | 'untrusted'>;
  /** The agent the caller acts as (its agent grant); none for a person. For the agent boundary. */
  callerAgent?: string | null;
  /** The agents a `kortix` operation configures or calls with these arguments (projects/lib/agent-boundary-targets.ts). */
  boundaryTargets?(operationId: string, args: Record<string, unknown>): Promise<{ kind: 'configure' | 'call'; targets: string[] } | null>;
  /** True for an agent session with no person behind it (a trigger run): calling another agent defaults to Block. */
  callerUnattended?: boolean;
  /** Records the audit row; returns the new execution id used in the approval URL. */
  recordExecution(rec: ExecutionRecord): Promise<string | null>;
  /** Set (`true`) or clear (`false`) `metadata.credential_rejected_at` on a
   *  connection: the upstream answered 401 to its stored credential. Optional:
   *  absent = the mark is never written. */
  markCredentialRejected?(connectionId: string, rejected: boolean): Promise<void>;
  /** `connection_credentials.kind` of the connection's stored credential, or
   *  null when it has none. Read only after an upstream 401, to name the fix. */
  credentialKind?(connectionId: string): Promise<string | null>;
  /** Approval carry-over: atomically claim a recent human approval for this
   *  exact request. The callback asks the session to continue, and its next
   *  attempt consumes the approval once instead of creating another gate. */
  consumeApprovedExecution?(input: {
    sessionId: string | null;
    actingUserId: string;
    connectorId: string;
    actionPath: string;
    requestDigest: string;
    /** An object when claimed: `resolvedDigest` is the approved row's
     *  `result_summary.resolved_digest`, the content the human saw;
     *  `resolvedError` is true when that content could not be read. */
  }): Promise<boolean | { resolvedDigest: string | null; resolvedError?: boolean }>;
  /**
   * The approved held run only: the gate is `approved`, its held row is
   * `dispatched`, and `requestDigest` (recomputed over the re-injected args)
   * equals the gate's digest. `resolvedDigest` / `resolvedError` feed the
   * content binding as a carry-over claim does. Absent = every held run refuses.
   */
  verifyHeldApproval?(input: {
    executionId: string;
    projectId: string;
    requestDigest: string;
  }): Promise<HeldApprovalVerdict>;
  /**
   * The open gate of this exact request whose held call is still held, queued
   * or running: an agent repeat gets that execution id, never a second gate.
   * Null when there is none.
   */
  findOpenHeldExecution?(input: {
    projectId: string;
    sessionId: string | null;
    actingUserId: string;
    connectorId: string;
    actionPath: string;
    requestDigest: string;
  }): Promise<string | null>;
  /** Approval enrichers by `enricherKey` (approval-enrichers.ts). Absent =
   *  the production registry. */
  approvalEnrichers?: Readonly<Record<string, ApprovalEnricher>>;
  /** Reuse a legacy client's pending row only when it identifies this exact
   *  session-bound request. Prevents a caller from relabeling another approval. */
  isPendingApprovalExecution?(input: {
    executionId: string;
    projectId: string;
    sessionId: string | null;
    actingUserId: string;
    connectorId: string;
    actionPath: string;
    requestDigest: string;
  }): Promise<boolean>;
  /**
   * Mint the standalone page URL where a human signs in and decides. Injected
   * (rather than imported) so the gateway stays unit-testable without config or
   * project-key material. Returns null when the deployment can't mint one.
   */
  mintApprovalLink?(input: {
    projectId: string;
    executionId: string;
    sessionId: string | null;
  }): string | null | Promise<string | null>;
  /**
   * Post an approval card into the chat thread of the session that made a
   * gated call (Slack). Resolves `posted: false` for sessions with no thread.
   * Injected so the gateway stays free of channel code.
   */
  postApprovalCard?(input: {
    projectId: string;
    sessionId: string;
    executionId: string;
    actionPath: string;
    risk: Risk;
    resultSummary: Record<string, unknown>;
    approvalUrl: string | null;
  }): Promise<{ posted: boolean }>;
  fetchImpl: FetchImpl;
  /** Composio execution through server-side sessions. */
  executeComposio?(input: {
    projectId: string;
    connectorSlug: string;
    connectionId: string;
    sessionId: string | null;
    toolkit: string;
    toolSlug: string;
    args: Record<string, unknown>;
    connectedAccountId: string | null;
    inputSchema?: Record<string, unknown> | null;
    signal?: AbortSignal;
  }): Promise<ExecResult>;
  /**
   * Computer (Agent Computer Tunnel) execution — required for `computer`
   * connectors. Relays one call to the machine of the account the generic
   * resolver chose, through the tunnel core.
   */
  executeComputerCall?(input: {
    tunnelId: string;
    accountId: string;
    projectId: string;
    sessionId: string | null;
    actorUserId: string;
    method: string;
    args: Record<string, unknown>;
  }): Promise<ComputerCallOutcome>;
  /** OFF disables ALL policy checks (legacy allow-all). Default ON. */
  enforcePolicies?: boolean;
  /** Upstream deadline per call. Default: KORTIX_CONNECTOR_CALL_TIMEOUT_MS (60 s). */
  callTimeoutMs?: number;
}

/** Result of a `computer` connector call (gateway maps it onto a CallResult). */
export type ComputerCallOutcome =
  | { ok: true; data: unknown }
  | {
      ok: false;
      /** `computer_unpaired` | `computer_owner_left` (its owner left the account) |
       *  `computer_offline` | `computer_capability_not_approved`,
       *  an access refusal on the machine (`computer_access_pending` |
       *  `computer_access_denied` | `computer_access_off`),
       *  `computer_desktop_permission_missing` (macOS has not given Kortix
       *  Accessibility or Screen Recording), or `error` for a
       *  failure on the machine or in the relay. */
      kind:
        | 'computer_unpaired'
        | 'computer_owner_left'
        | 'computer_offline'
        | 'computer_capability_not_approved'
        | 'computer_access_pending'
        | 'computer_access_denied'
        | 'computer_access_off'
        | 'computer_desktop_permission_missing'
        | 'error';
      message: string;
    };

export interface CallInput {
  projectId: string;
  accountId: string;
  subject: ShareSubject;
  sessionId?: string | null;
  /** The presented account token's id (`account_tokens.token_id`), when the
   *  caller authenticated with one. With `sessionId` it identifies an agent
   *  session — the only caller that gets a Kortix App assertion. */
  actingTokenId?: string | null;
  connectorSlug: string;
  /** Connector-relative action path (e.g. `charges.create`). */
  actionPath: string;
  args?: Record<string, unknown>;
  /** @deprecated Older clients can identify an existing pending row. The
   *  gateway never blocks or polls it. */
  approvalExecutionId?: string | null;
  /** The agent's own words on what a gated call does ("sends draft X to Y").
   *  Shown to the approver next to the arguments, labelled unverified. Never
   *  sent to the provider and outside the request digest. */
  approvalContext?: string | null;
  /** The calling agent's policy set on this connector, from the caller's
   *  agent grant (`AgentGrant.policySets`), resolved by the HTTP route. Never
   *  read from the request body. Absent/null = base rules. */
  policySet?: CallPolicySet | null;
  /** The approved held run (connectors/held-call-run.ts) only. The route
   *  builds `CallInput` field by field and never sets it. */
  heldApproval?: { executionId: string; approvedBy: string | null } | null;
  /** The calling agent's grant, from its principal: the `kortix` connector
   *  decides an operation with it exactly as the agent rule gate does for a
   *  direct call. Absent/null for a person and for callers with no agent. */
  agentGrant?: AgentGrant | null;
}

export type HeldApprovalVerdict =
  | { ok: true; resolvedDigest: string | null; resolvedError: boolean }
  /** `request_changed`: the re-injected args no longer give the approved digest. */
  | { ok: false; reason: 'request_changed' | 'approval_not_found' };

export interface CallPolicySet {
  name: string;
  /** The agent whose grant named the set (audit + approval card). */
  agent: string;
  /** The manifest commit the grant was derived from, when known. */
  manifestCommit: string | null;
}

/** Which account a successful call ran as — echoed on the wire (router.ts). */
export interface CallResultAccount {
  connection_id: string;
  label: string;
  owner_type: string;
}

/** The kind of binding that ran a call: `openapi`, `http`, `mcp`, `graphql`, `composio`, … */
export type CallBinding = ActionBinding['kind'];

export type CallResult =
  | {
      status: 'ok';
      data: unknown;
      risk: Risk;
      account?: CallResultAccount;
      binding: CallBinding;
      /** The payload without the binding's envelope (see `callOutput`). */
      output: unknown;
      /** The upstream HTTP status. Null when no HTTP upstream answered (a computer). */
      upstreamStatus: number | null;
      /** A failure the upstream reported inside a 2xx answer (MCP `isError`, GraphQL `errors`). */
      upstreamError?: string;
    }
  /** `message`: the sentence the agent reads, for a denial whose fix is not in `reason` alone. */
  | {
      status: 'denied';
      reason: string;
      message?: string;
      policySet?: string;
      agent?: string;
      /** `action_not_found`: the connector's closest action paths, best first. */
      suggestions?: string[];
    }
  | {
      status: 'pending_approval';
      reason: string;
      /** The execution awaiting a human decision. */
      executionId?: string | null;
      /** Always false. The decision returns through the session callback. */
      retryable?: boolean;
      /**
       * Standalone page where a human signs in and decides. Handed to the agent
       * so it can relay the decision request wherever the human actually is
       * (chat, email) instead of assuming someone is watching the session.
       * Null when the deployment can't mint one.
       */
      approvalUrl?: string | null;
      /** One-line redacted "what is this?" — safe to paste alongside the link. */
      approvalSummary?: string | null;
      /** Agent instruction for the asynchronous handoff. */
      approvalInstructions?: string | null;
      /** True when the gate holds the input: Kortix runs the call once after
       *  approval and the caller must not repeat it. Absent: the caller repeats it. */
      runsOnApproval?: boolean;
    }
  | {
      status: 'error';
      reason: string;
      /** Set once the action resolved. */
      binding?: CallBinding;
      /** The upstream HTTP status when an upstream answered. */
      upstreamStatus?: number;
      /** The upstream's Retry-After, in seconds, when it sent one. */
      retryAfterSeconds?: number;
    };

/**
 * The largest upstream answer a call reads. The body is held as text, parsed,
 * and serialized again into the `/call` response, so the API holds several
 * copies of it at once.
 */
const MAX_UPSTREAM_RESPONSE_BYTES = 64 * 1024 * 1024;

/** Reason prefix of a call that hit the upstream deadline. */
export const UPSTREAM_TIMEOUT = 'upstream_timeout';

/**
 * The upstream-failure warn is rate-limited per call path. A provider outage
 * plus one agent repeating the failed call every few seconds used to log one
 * warn per attempt: prod, 2026-11-07, 28 warns in one hour for
 * `linear.run_query_or_mutation` against a baseline near zero (KRTX-4446),
 * and it read as a new log-pattern anomaly. KRTX-614 learning ("rate limit
 * the warning for expected backpressure", also #8212): the FIRST failure of
 * a call path always warns, then at most one per interval. Every failure
 * still returns its `reason` and writes its own audit row.
 */
const UPSTREAM_WARN_INTERVAL_MS = 60_000;
/**
 * A Composio-edge 403 block is deterministic: the same arguments are refused
 * again and the SDK no longer retries it, so only a caller that keeps sending
 * the blocked payload repeats it (about 3 an hour in prod after KRTX-4722's
 * first fix, against a 1.71 an hour baseline). One warn an hour per call path
 * names the block; the audit row of every refusal stays. The call is NOT
 * refused locally: the WAF matches the payload, so a per-path circuit breaker
 * would also refuse the same path's calls the edge lets through.
 */
const EDGE_REFUSED_WARN_INTERVAL_MS = 3_600_000;
const UPSTREAM_WARN_MAX_PATHS = 128;
// replica-local: per-process warn throttle. A throttle shared across replicas would
// either need a database round-trip per failure or leave one window open, and
// a per-replica window can only over-report by one line per replica per interval.
const lastUpstreamWarnAt = new Map<string, number>(); // key -> suppressed until (ms epoch)

/** `key` is the call path, suffixed per failure class; the map holds when each key may warn next. */
function shouldLogUpstreamWarn(key: string, intervalMs: number): boolean {
  const now = Date.now();
  if (lastUpstreamWarnAt.size >= UPSTREAM_WARN_MAX_PATHS && !lastUpstreamWarnAt.has(key)) {
    for (const [k, until] of lastUpstreamWarnAt) {
      if (until <= now) lastUpstreamWarnAt.delete(k);
      if (lastUpstreamWarnAt.size < UPSTREAM_WARN_MAX_PATHS) break;
    }
    if (lastUpstreamWarnAt.size >= UPSTREAM_WARN_MAX_PATHS) {
      // A flood of distinct failing paths inside one interval (an outage on a
      // large catalogue) drops the oldest entry, in insertion order, so the
      // map stays bounded; that path's next failure warns again.
      const oldest = lastUpstreamWarnAt.keys().next().value;
      if (oldest !== undefined) lastUpstreamWarnAt.delete(oldest);
    }
  }
  const until = lastUpstreamWarnAt.get(key);
  if (until !== undefined && now < until) return false;
  lastUpstreamWarnAt.set(key, now + intervalMs);
  return true;
}

/** A channel call with an argument its action does not declare (HTTP 400). */
export const INVALID_ARGS = 'invalid_args';

/**
 * The upstream deadline: below Cloudflare's 100 s proxy timeout, so the
 * caller always gets the gateway's answer. A client timeout must exceed it.
 */
function callTimeoutMs(deps: GatewayDeps): number {
  return deps.callTimeoutMs ?? configuredTimeoutMs('KORTIX_CONNECTOR_CALL_TIMEOUT_MS', 60_000, 1_000);
}

function isTimeout(error: unknown): boolean {
  // Ours (withTimeout) and the fetch abort (AbortSignal.timeout) share the name.
  return (error as { name?: unknown } | null)?.name === 'TimeoutError';
}


const MAX_APPROVAL_CONTEXT = 4_000;
const CARD_POST_BUDGET_MS = 5_000;
const CARD_POSTED =
  'An approval card with Approve / Deny / Reply buttons was posted in the chat thread; the human decides there. Do not repost approval_url. Stop this turn';

/** A card that is slow or fails must never fail or stall the gated call. */
async function postCardWithin(ms: number, post: () => Promise<{ posted: boolean }>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      post().then((r) => r.posted === true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } catch (error) {
    logger.warn(`[connector] approval card post failed: ${(error as Error).message}`);
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
/** A held call in a session: the card in the session is where a person decides. */
const IN_SESSION_APPROVAL =
  'A person approves or denies it on the approval card in this session. Do not post a link or ask them to open one. Stop this turn.';
const CONTEXT_HINT =
  ' Next time pass approval_context (CLI: --reason) describing the effect, so the approver can judge it.';

const SLACK_CHANNEL_ACTIONS = new Set(channelCatalog('slack').map((a) => a.path));
const EMAIL_CHANNEL_ACTIONS = new Set(channelCatalog('email').map((a) => a.path));
const PHONE_CHANNEL_ACTIONS = new Set(channelCatalog('phone').map((a) => a.path));

async function resolveConnectorForCall(
  deps: GatewayDeps,
  input: CallInput,
): Promise<{ slug: string; connector: GatewayConnector | null }> {
  // Back-compat for sandboxes baked before the reserved channel slug existed:
  // old `slack` CLI shims call connector="slack" with the fixed channel action
  // names. A project may also have a user-defined connector named
  // `slack`; prefer the platform-owned channel connector for those native Slack
  // CLI actions so the user connector cannot shadow thread/history/search reads.
  if (input.connectorSlug === 'slack' && SLACK_CHANNEL_ACTIONS.has(input.actionPath)) {
    const channelConnector = await deps.loadConnectorBySlug(
      input.projectId,
      SLACK_CHANNEL_CONNECTOR_SLUG,
    );
    if (channelConnector?.enabled && channelConnector.provider === 'channel') {
      return {
        slug: SLACK_CHANNEL_CONNECTOR_SLUG,
        connector: channelConnector,
      };
    }
  }

  if (input.connectorSlug === 'email' && EMAIL_CHANNEL_ACTIONS.has(input.actionPath)) {
    const channelConnector = await deps.loadConnectorBySlug(
      input.projectId,
      EMAIL_CHANNEL_CONNECTOR_SLUG,
    );
    if (channelConnector?.enabled && channelConnector.provider === 'channel') {
      return {
        slug: EMAIL_CHANNEL_CONNECTOR_SLUG,
        connector: channelConnector,
      };
    }
  }

  // `phone` is the public alias of the reserved `kortix_phone`.
  if (input.connectorSlug === 'phone' && PHONE_CHANNEL_ACTIONS.has(input.actionPath)) {
    const channelConnector = await deps.loadConnectorBySlug(input.projectId, PHONE_CHANNEL_CONNECTOR_SLUG);
    if (channelConnector?.enabled && channelConnector.provider === 'channel') {
      return { slug: PHONE_CHANNEL_CONNECTOR_SLUG, connector: channelConnector };
    }
  }

  return {
    slug: input.connectorSlug,
    connector: await deps.loadConnectorBySlug(input.projectId, input.connectorSlug),
  };
}

/**
 * The account echo for a successful call — `undefined` when the connector
 * resolved no connection (a no-credential/public connector).
 */
function gatewayConnectorAccount(connector: GatewayConnector): CallResultAccount | undefined {
  if (!connector.connectionId) return undefined;
  return {
    connection_id: connector.connectionId,
    label: connector.connectionLabel ?? '',
    owner_type: connector.connectionOwnerType ?? 'project',
  };
}

/**
 * Is this connector usable for this call? Access is public-by-default —
 * connectors are project-wide visible; the ONLY gate is the agent-side
 * `[[agents]].connectors` grant (enforced earlier, at the router, via
 * `agentMayUseConnector`). This function is left with just the credential
 * check (by mode).
 */
async function connectorUsable(
  deps: GatewayDeps,
  connector: GatewayConnector,
  input: CallInput,
  credentialOverride?: string | null,
): Promise<{ ok: true; secret: string | null } | { ok: false; reason: string }> {
  // Composio never uses connector credentials. Its account binding and session
  // id are server-owned fields on the selected connector_connections row. This
  // branch also lets no-auth toolkits execute without inventing a credential.
  if (connector.provider === 'composio') {
    if (!connector.connectionId) return { ok: false, reason: 'composio_connection_missing' };
    if (!connector.hasAuth || connector.connectionMetadata?.is_no_auth === true) {
      return { ok: true, secret: null };
    }
    if (typeof connector.connectionMetadata?.connected_account_id === 'string') {
      return { ok: true, secret: null };
    }
    // The person may have finished the sign-in at Composio with no finalize
    // to record it. The execution below reads the recorded account.
    const recorded = await finishedComposioAuthorization(deps, connector, input.projectId);
    if (!recorded) return { ok: false, reason: 'needs_auth' };
    connector.connectionMetadata = recorded;
    return { ok: true, secret: null };
  }
  // Credential — none needed (public), or the one shared project credential.
  // (`per_user` — each member's own — was removed 2026-07-05; every connector
  // now resolves the shared, userId-null credential.)
  if (!connector.hasAuth) return { ok: true, secret: null };
  if (credentialOverride != null) return { ok: true, secret: credentialOverride };
  const secret = await deps.resolveCredential(connector, null);
  if (secret == null) return { ok: false, reason: 'needs_auth' };
  return { ok: true, secret };
}

/**
 * The account a started Composio sign-in landed, recorded now, or null. Only a
 * row that holds a Composio `session_id` is asked about. A failed lookup is
 * not a verdict: the call fails closed with `needs_auth`, as it did before
 * the lookup existed.
 */
async function finishedComposioAuthorization(
  deps: GatewayDeps,
  connector: GatewayConnector,
  projectId: string,
): Promise<Record<string, unknown> | null> {
  if (!deps.completeComposioAuthorization) return null;
  if (typeof connector.connectionMetadata?.session_id !== 'string') return null;
  try {
    const metadata = await deps.completeComposioAuthorization({ projectId, connector });
    if (!metadata) return null;
    return typeof metadata.connected_account_id === 'string' || metadata.is_no_auth === true ? metadata : null;
  } catch {
    return null;
  }
}

async function resolveEmailExecutionContext(
  deps: GatewayDeps,
  input: CallInput,
  connector: GatewayConnector,
  connectorSlug: string,
): Promise<{ args: Record<string, unknown>; secretOverride: string | null }> {
  const args = { ...(input.args ?? {}) };
  if (
    connector.provider !== 'channel' ||
    connector.platform !== 'email' ||
    !EMAIL_CHANNEL_ACTIONS.has(input.actionPath)
  ) {
    return { args, secretOverride: null };
  }

  // Session metadata is user-writable and is never an authorization source.
  // A selected connection may carry a server-owned inbox id; legacy/default
  // connectors otherwise resolve their existing install context.
  const connectionInboxId =
    typeof connector.connectionMetadata?.inbox_id === 'string'
      ? connector.connectionMetadata.inbox_id
      : null;
  const metadataContext =
    input.sessionId && deps.loadEmailSessionContext
      ? await deps.loadEmailSessionContext(input.projectId, input.sessionId)
      : null;
  const sessionContext = connectionInboxId
    ? {
        inboxId: connectionInboxId,
        threadId: metadataContext?.threadId ?? null,
        messageId: metadataContext?.messageId ?? null,
      }
    : null;
  const connectorContext =
    !sessionContext?.inboxId && deps.loadEmailConnectorContext
      ? await deps.loadEmailConnectorContext(input.projectId, connectorSlug)
      : null;
  const authorizedInboxContext = sessionContext?.inboxId ? sessionContext : connectorContext;
  const context = authorizedInboxContext
    ? {
        ...authorizedInboxContext,
        threadId: metadataContext?.threadId ?? null,
        messageId: metadataContext?.messageId ?? null,
      }
    : null;
  if (!context?.inboxId) return { args, secretOverride: null };

  args.inbox_id = context.inboxId;
  // Inside an email session the thread and the email it answers are the
  // session's own: Resend addresses a reply as thread + email.
  const answersSessionEmail =
    input.actionPath === 'reply_message' ||
    input.actionPath === 'reply_all_message' ||
    input.actionPath === 'get_message';
  if (
    'threadId' in context &&
    context.threadId &&
    (answersSessionEmail || input.actionPath === 'get_thread' || input.actionPath === 'list_messages')
  ) {
    args.thread_id = context.threadId;
  }
  if (answersSessionEmail && 'messageId' in context && context.messageId) {
    args.message_id = context.messageId;
  }

  const secretOverride =
    sessionContext?.inboxId && deps.resolveEmailCredentialForInbox
      ? await deps.resolveEmailCredentialForInbox(input.projectId, context.inboxId)
      : null;
  return { args, secretOverride };
}

/**
 * A `kortix_phone` call acts on one number: the session's (or the selected)
 * account, else the project's default number. The action server reads the
 * number and the session only from the signed token, never from the args.
 */
async function resolvePhoneExecutionContext(
  deps: GatewayDeps,
  input: CallInput,
  connector: GatewayConnector,
): Promise<{ args: Record<string, unknown>; secretOverride: string | null }> {
  const args = { ...(input.args ?? {}) };
  if (!deps.phoneActionToken) return { args, secretOverride: null };
  const connectionId = typeof connector.connectionMetadata?.phone_number === 'string' ? (connector.connectionId ?? null) : null;
  return { args, secretOverride: await deps.phoneActionToken(input.projectId, connectionId, input.sessionId ?? null) };
}

/**
 * A `kortix_browser` call acts on one Browser account: the one this call resolved
 * (`--account`, the session's binding, the only one), or on none (`create_account`;
 * `open` and `close` with no `--account`: the session's own browser). Its Bearer
 * is minted per call and names that account, the session and the person.
 */
function resolveBrowserExecutionContext(
  deps: GatewayDeps,
  input: CallInput,
  connector: GatewayConnector,
): { args: Record<string, unknown>; secretOverride: string | null } {
  const args = { ...(input.args ?? {}) };
  if (!deps.browserCallToken || (!connector.connectionId && !runsAccountless(connector.baseUrl, input.actionPath, !!deps.requestedAccount))) {
    return { args, secretOverride: null };
  }
  return {
    args,
    secretOverride: deps.browserCallToken({
      projectId: input.projectId,
      connectorId: connector.connectorId,
      connectionId: connector.connectionId ?? null,
      sessionId: input.sessionId ?? null,
      userId: input.subject.userId ?? null,
    }),
  };
}

const isBrowserAccountsConnector = (connector: GatewayConnector): boolean =>
  connector.provider === 'mcp' && !!connector.baseUrl && kortixAgentServiceForUrl(connector.baseUrl) === 'browser';

/** Run one connector call through the full gateway path. */
/**
 * The App gate credential for this call, or null. Only an agent session (a
 * session id AND the token it presented) calling an openapi/http connector is
 * considered, and `deps.appAuthorizationFor` decides whether the base URL is an
 * App of the same project. A lookup failure never fails the call: the request
 * goes out exactly as it did before this existed.
 */
async function appAuthorizationForCall(
  deps: GatewayDeps,
  input: CallInput,
  connector: GatewayConnector,
  binding: ActionBinding,
): Promise<string | null> {
  if (!deps.appAuthorizationFor || !input.sessionId || !input.actingTokenId) return null;
  const baseUrl =
    binding.kind === 'openapi'
      ? (connector.baseUrl ?? binding.server)
      : binding.kind === 'http'
        ? connector.baseUrl
        : null;
  if (!baseUrl) return null;
  try {
    return await deps.appAuthorizationFor({
      projectId: input.projectId,
      baseUrl,
      sessionId: input.sessionId,
      tokenId: input.actingTokenId,
    });
  } catch (error) {
    logger.warn('[connector] App assertion lookup failed; calling without it', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * The connector's credential is a project secret whose audience does not
 * include the person this call acts for (projects/lib/secret-audience.ts).
 * `resolveCredential` throws it instead of returning null, so the caller is
 * told the truth — not shared with them — rather than `needs_auth`.
 */
export class CredentialNotSharedError extends Error {
  readonly reason = 'credential_not_shared';
  constructor(identifier: string) {
    super(
      `The credential ${identifier} is shared only with specific people, and this call does not run as one of them. ` +
        'It works in a private session of someone it is shared with. Ask its owner to share it with you.',
    );
    this.name = 'CredentialNotSharedError';
  }
}

/** A call that runs as no account (kortix-agent/host.ts `runsAccountless`): `create_account`, or the Browser's `open` and `close` with no `--account`. */
async function accountlessTarget(deps: GatewayDeps, input: CallInput): Promise<{ slug: string; connector: GatewayConnector } | null> {
  if (!deps.loadAccountlessConnector || !mayRunAccountless(input.actionPath)) return null;
  const connector = await deps.loadAccountlessConnector(input.projectId, input.connectorSlug);
  return connector && runsAccountless(connector.baseUrl, input.actionPath, !!deps.requestedAccount) ? { slug: input.connectorSlug, connector } : null;
}

/** The other spelling of a renamed Toolbox tool: its new name for an old one, its old name for a new one. */
function toolboxOtherName(name: string): string | null {
  return TOOLBOX_RENAMED_TOOLS[name] ?? Object.keys(TOOLBOX_RENAMED_TOOLS).find((old) => TOOLBOX_RENAMED_TOOLS[old] === name) ?? null;
}

export async function handleCall(deps: GatewayDeps, input: CallInput): Promise<CallResult> {
  markTiming('gw');
  const accountless = await accountlessTarget(deps, input);
  const resolved = accountless ?? (await resolveConnectorForCall(deps, input));
  let fullPath = `${resolved.slug}.${input.actionPath}`;

  const selection = await selectComputerAccountForCall(deps, input, resolved.slug, resolved.connector);
  if ('status' in selection) return selection;
  input = selection.input;
  const connector = selection.connector;
  if (!connector || !connector.enabled) {
    const reason = !connector
      ? deps.explainMissingConnector
        ? await deps.explainMissingConnector(input.projectId, resolved.slug)
        : 'connector_not_found'
      : 'connector_disabled';
    await audit(deps, input, null, 'denied', null, { reason });
    return { status: 'denied', reason };
  }

  // The account is resolved now: its rule set decides (the caller's set for
  // an agent with no access rows, so nothing changes for it).
  if (deps.policySetForAccount) {
    input = { ...input, policySet: deps.policySetForAccount(resolved.slug, connector.connectionId ?? null) };
  }

  let loadedAction = await deps.loadAction(connector.connectorId, input.actionPath, connector.provider);
  // A renamed Kortix Toolbox tool runs under the name the workspace's catalog
  // holds: a box built before the rename calls the old name, a catalog synced
  // before it holds the old name (its rules are renamed in the same sync).
  const otherName = !loadedAction && resolved.slug === TOOLBOX_CONNECTOR_SLUG ? toolboxOtherName(input.actionPath) : null;
  if (otherName) {
    loadedAction = await deps.loadAction(connector.connectorId, otherName, connector.provider);
    if (loadedAction) {
      input = { ...input, actionPath: otherName };
      fullPath = `${resolved.slug}.${otherName}`;
    }
  }
  // A call that runs as no account reaches no person's identity: a read, so a workspace that asks before writes does not ask.
  const action = loadedAction && accountless ? { ...loadedAction, risk: 'read' as const } : loadedAction;
  if (!action) {
    const suggestions = deps.suggestActions
      ? await deps.suggestActions(connector.connectorId, input.actionPath, connector.provider).catch(() => [])
      : [];
    await audit(deps, input, connector, 'denied', null, {
      reason: 'action_not_found',
      ...(suggestions.length > 0 ? { suggestions } : {}),
    });
    return { status: 'denied', reason: 'action_not_found', ...(suggestions.length > 0 ? { suggestions } : {}) };
  }

  // Browser account tools write durable state on the account (`open` creates and binds a browser,
  // `close` saves the sealed profile, `report_signed_out` flips the account's state). A platform
  // operator acting as a customer may only read the account's status.
  if (isBrowserAccountsConnector(connector) && input.actionPath !== 'status') {
    const { getImpersonationContext } = await import('../shared/impersonation');
    if (getImpersonationContext()) {
      const message = 'Browser accounts cannot be changed while acting as a customer. Only status is available.';
      await audit(deps, input, connector, 'denied', null, { reason: 'impersonation_forbidden' });
      return { status: 'denied', reason: 'impersonation_forbidden', message };
    }
  }

  // A channel call carries only the arguments its action declares: the gates
  // below check those, and an undeclared `body` would replace the whole
  // request they checked (buildHttpRequest sends it verbatim). A Kortix
  // agent-identity tool reads its declared arguments only, so an undeclared
  // one (a two-factor seed under another name) never reaches a preview.
  const undeclared =
    connector.provider === 'channel'
      ? undeclaredChannelArg(connector.platform ?? '', input.actionPath, input.args ?? {})
      : connector.provider === 'mcp' && connector.baseUrl && kortixAgentServiceForUrl(connector.baseUrl)
        ? undeclaredArgReason(action.inputSchema, input.args ?? {}, input.actionPath)
        : null;
  if (undeclared) {
    await audit(deps, input, connector, 'denied', action.risk, { reason: INVALID_ARGS, message: undeclared });
    return { status: 'denied', reason: INVALID_ARGS, message: undeclared };
  }

  // A path argument the caller left empty goes out as an empty URL segment and
  // the provider answers a misleading error for the truncated URL — Stripe:
  // `GET /v1/payment_intents/` 404 "Unrecognized request URL" (prod 2026-11-09:
  // a caller refetched without the id 101 times in one burst, KRTX-4539).
  // Answer here with the argument the caller must fill, before any credential,
  // approval or upstream call. Channel calls fill their path values from the
  // session context later, so they are exempt.
  const emptyPathArg =
    connector.provider !== 'channel' && (action.binding.kind === 'openapi' || action.binding.kind === 'http')
      ? missingPathArg(action.binding.path, input.args)
      : null;
  if (emptyPathArg !== null) {
    const message = `The required argument ${emptyPathArg} is missing or empty. Call ${fullPath} again with a non-empty ${emptyPathArg}.`;
    await audit(deps, input, connector, 'denied', action.risk, { reason: INVALID_ARGS, message });
    return { status: 'denied', reason: INVALID_ARGS, message };
  }

  // A missing required argument or a wrong JSON type is the caller's mistake:
  // answer it here, naming the argument, instead of letting the provider
  // answer a misleading `upstream_404`. Channel calls are filled from the
  // session context later, so they are exempt like the path check above.
  const schemaMismatch =
    connector.provider !== 'channel' ? invalidArgsReason(action.inputSchema, input.args, fullPath) : null;
  if (schemaMismatch !== null) {
    await audit(deps, input, connector, 'denied', action.risk, { reason: INVALID_ARGS, message: schemaMismatch });
    return { status: 'denied', reason: INVALID_ARGS, message: schemaMismatch };
  }

  // Before any credential, approval or provider call: a read of another
  // project's conversation, or a write into it, never leaves the API.
  const channelInput: ChannelReadInput = {
    projectId: input.projectId,
    sessionId: input.sessionId ?? null,
    userId: input.subject.userId,
    platform: connector.platform ?? null,
    actionPath: input.actionPath,
    args: input.args ?? {},
    risk: action.risk,
  };
  const channelGate =
    connector.provider === 'channel' && deps.gateChannelRead ? await deps.gateChannelRead(channelInput) : null;
  const channelWrite =
    connector.provider === 'channel' && deps.gateChannelWrite ? await deps.gateChannelWrite(channelInput) : null;
  const channelRefusal = channelGate?.refusal ?? channelWrite?.refusal ?? null;
  if (channelRefusal) {
    const { reason, message } = channelRefusal;
    await audit(deps, input, connector, 'denied', action.risk, { reason, message });
    return { status: 'denied', reason, message };
  }

  const boundaryRefusal =
    connector.provider === 'composio'
      ? await deps.connectorDataBoundaryRefusal?.(input.accountId)
      : null;
  if (boundaryRefusal) {
    await audit(deps, input, connector, 'denied', action.risk, { reason: 'data_boundary' });
    return { status: 'denied', reason: 'data_boundary', message: boundaryRefusal };
  }

  const emailExecution =
    connector.provider === 'channel' && connector.platform === 'phone'
      ? await resolvePhoneExecutionContext(deps, input, connector)
      : isBrowserAccountsConnector(connector)
        ? resolveBrowserExecutionContext(deps, input, connector)
        : await resolveEmailExecutionContext(deps, input, connector, resolved.slug);
  let usable: Awaited<ReturnType<typeof connectorUsable>>;
  try {
    usable = await connectorUsable(deps, connector, input, emailExecution.secretOverride);
  } catch (error) {
    if (error instanceof CredentialNotSharedError) {
      await audit(deps, input, connector, 'denied', action.risk, { reason: error.reason });
      return { status: 'denied', reason: error.reason, message: error.message };
    }
    if (error instanceof SecretUndecryptableError) {
      await audit(deps, input, connector, 'denied', action.risk, { reason: 'credential_undecryptable' });
      return { status: 'denied', reason: 'credential_undecryptable', message: error.message };
    }
    const reason = (error as Error).message || 'credential_resolution_failed';
    await audit(deps, input, connector, 'error', action.risk, {
      reason: reason.slice(0, 500),
    });
    return { status: 'error', reason };
  }
  if (!usable.ok) {
    await audit(deps, input, connector, 'denied', action.risk, {
      reason: usable.reason,
    });
    return { status: 'denied', reason: usable.reason };
  }

  const executionArgs = emailExecution.args;
  const executionSecret = usable.secret;
  const requestDigest = connectorRequestDigest(
    input.connectorSlug,
    input.actionPath,
    executionArgs,
    {
      connectionId: connector.connectionId ?? null,
      provider: connector.provider,
      baseUrl: connector.baseUrl,
      binding: action.binding,
    },
  );

  // The approved held run: the approval covers this exact request only. The
  // check runs before policy, so a drifted request never runs on an `allow`.
  let heldVerdict: HeldApprovalVerdict | null = null;
  if (input.heldApproval) {
    heldVerdict = deps.verifyHeldApproval
      ? await deps.verifyHeldApproval({
          executionId: input.heldApproval.executionId,
          projectId: input.projectId,
          requestDigest,
        })
      : { ok: false, reason: 'approval_not_found' };
    if (!heldVerdict.ok) {
      await audit(deps, input, connector, 'denied', action.risk, { reason: heldVerdict.reason }, requestDigest);
      return { status: 'denied', reason: heldVerdict.reason };
    }
  }

  // Layered enforcement: project → connection → risk default.
  if (deps.enforcePolicies !== false) {
    const gated = await enforceCallPolicies(
      deps,
      input,
      connector,
      action,
      fullPath,
      executionArgs,
      requestDigest,
      heldVerdict,
    );
    if (gated) return gated;
  }

  return runConnectorAction(
    deps,
    input,
    connector,
    action,
    fullPath,
    executionArgs,
    executionSecret,
    channelGate,
    channelWrite,
  );
}

// v2 X7: older agents select a machine with a `computer` argument. Map it to
// that account and strip it; relaying it would run the call on the default
// machine instead. An unknown name is refused, never ignored.
async function selectComputerAccountForCall(
  deps: GatewayDeps,
  input: CallInput,
  slug: string,
  connector: GatewayConnector | null,
): Promise<CallResult | { input: CallInput; connector: GatewayConnector | null }> {
  if (input.args && Object.hasOwn(input.args, 'computer') && deps.selectComputerAccount) {
    const { computer: selector, ...args } = input.args;
    const selected = await deps.selectComputerAccount(input.projectId, slug, selector);
    if (selected !== 'not_computer') {
      input = { ...input, args };
      if (!selected) {
        const reason = `account_not_found: no computer account you can use matches "${String(selector).slice(0, 120)}". Select the computer with --account "<name>".`;
        await audit(deps, input, null, 'denied', null, { reason: 'account_not_found' });
        return { status: 'denied', reason };
      }
      connector = selected;
    }
  }
  return { input, connector };
}

/**
 * What the handler reads, for the agent boundary: the JSON body's own keys and
 * the path parameters, which win. Never a query parameter, which the handler
 * may not read (middleware/agent-operation-gate.ts `boundaryArgs`).
 */
function kortixBoundaryArgs(op: { parameters?: readonly { name: string; in: string }[] }, args: Record<string, unknown>): Record<string, unknown> {
  const { body, ...params } = args;
  const path = Object.fromEntries((op.parameters ?? []).filter((p) => p.in === 'path' && params[p.name] !== undefined).map((p) => [p.name, params[p.name]]));
  return { ...(body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {}), ...path };
}

/**
 * A `kortix` call's arguments as a rule reads them: the JSON body's own keys,
 * then the parameters, which win: a body key never stands in for the
 * parameter the request runs with. The agent rule gate builds the same view
 * (middleware/agent-operation-gate.ts `requestArgs`).
 */
function kortixRuleArgs(args: Record<string, unknown>): Record<string, unknown> {
  const { body, ...params } = args;
  return body && typeof body === 'object' && !Array.isArray(body) ? { ...(body as Record<string, unknown>), ...params } : params;
}

/**
 * Layered enforcement: project → connection → risk default. Returns the
 * result to answer with when policy blocks the call or holds it for approval,
 * or null when the call may run.
 */
async function enforceCallPolicies(
  deps: GatewayDeps,
  input: CallInput,
  connector: GatewayConnector,
  action: GatewayAction,
  fullPath: string,
  executionArgs: Record<string, unknown>,
  requestDigest: string,
  heldVerdict: Extract<HeldApprovalVerdict, { ok: true }> | null,
): Promise<CallResult | null> {
  const policySet = input.policySet ?? null;
  const [connectorPolicies, projectPolicies, defaultMode, setPolicies] = await Promise.all([
    deps.loadPolicies(connector.connectorId),
    deps.loadProjectPolicies?.(input.projectId) ?? Promise.resolve([] as Policy[]),
    deps.loadDefaultMode?.(input.projectId) ?? Promise.resolve('allow_all' as DefaultMode),
    // Fail closed: no loader, a failed load and an unknown set all read as
    // missing, and a missing set blocks.
    policySet
      ? (deps.loadPolicySet?.(connector.connectorId, policySet.name).catch(() => null) ?? Promise.resolve(null))
      : Promise.resolve(undefined),
  ]);
  const setMissing = policySet !== null && setPolicies === null;
  // `kortix` is the Kortix API: only project rules that name it apply, and it
  // defaults to allow (the caller's IAM role decides in the handler), exactly
  // as the agent rule gate decides a direct API call (iam/kortix-rules.ts).
  // Identified by what it reaches, not only by its slug: no other connector
  // reaches the Kortix API outside these rules (kortix-agent/host.ts refuses
  // one, and a row that predates that check is still decided here).
  const isKortix =
    input.connectorSlug === KORTIX_CONNECTOR_SLUG ||
    (connector.provider === 'mcp' && !!connector.baseUrl && kortixAgentServiceForUrl(connector.baseUrl) === 'kortix');
  // Built once per gated call: the redacted preview goes in the audit row and
  // the one-liner rides alongside the link, so an out-of-band relay ("approve
  // this: <url>") is still specific about what is being approved.
  const argsPreviewDetails = buildArgsPreviewDetails(executionArgs);
  const argsPreview = argsPreviewDetails.preview;
  const approvalContext =
    input.approvalContext?.trim().slice(0, MAX_APPROVAL_CONTEXT) || null;
  // Keys are OMITTED when empty rather than set to null: the pending_approval
  // result is a wire shape other code compares against, and a key that carries
  // no information shouldn't change it.
  // `held`: the gate stored the input, so Kortix runs the call after
  // approval. Otherwise the caller repeats it (APPROVAL_RERUN_RULE).
  // In a session the approval card is the one place a person decides (the
  // session's pending approvals carry their own link, a chat card gets
  // `cardUrl`): the agent gets no bearer link to repost. A caller outside a
  // session gets the link to share.
  const approvalExtras = async (executionId: string | null | undefined, held: boolean) => {
    const inSession = Boolean(input.sessionId);
    const minted =
      executionId && deps.mintApprovalLink
        ? await deps.mintApprovalLink({
            projectId: input.projectId,
            executionId,
            sessionId: input.sessionId ?? null,
          })
        : null;
    const url = inSession ? null : minted;
    const summary = summarizeArgsPreview(argsPreview);
    const hint = approvalContext ? '' : CONTEXT_HINT;
    const rule = held && executionId ? heldRunRule({ projectId: input.projectId, executionId, sessionId: input.sessionId ?? null }) : APPROVAL_RERUN_RULE;
    const approvalInstructions = inSession && executionId
      ? `${IN_SESSION_APPROVAL}${held ? '' : ' Kortix resumes the session after approve or deny.'} ${rule}${hint}`
      : url
        ? `Share approval_url with a human. ${rule}${hint}`
        : null;
    return {
      cardUrl: minted,
      forCaller: {
        ...(url ? { approvalUrl: url } : {}),
        ...(summary ? { approvalSummary: summary } : {}),
        ...(approvalInstructions ? { approvalInstructions } : {}),
      },
    };
  };

  // An untrusted session (shared/session-trust.ts) gets the untrusted rules first.
  const trust = input.sessionId && deps.sessionTrust ? await deps.sessionTrust(input.sessionId) : 'principal';
  let decision: { action: PolicyAction; source: string; rule?: Policy };
  if (isKortix) {
    // `kortix` is the Kortix API: the one decision the agent rule gate makes
    // for a direct call (iam/kortix-rules.ts), with the caller's own grant, so
    // both paths agree. The in-process request skips the gate, so this is the
    // decision its operation gets.
    const op = operationById(input.actionPath);
    // Whose config this write changes, or which agents it calls (iam/kortix-rules.ts decideAgentBoundary).
    const boundaryTargets = op && deps.callerAgent && deps.boundaryTargets
      ? await deps.boundaryTargets(op.operation.id, kortixBoundaryArgs(op, executionArgs))
      : null;
    const boundary = boundaryTargets && deps.callerAgent
      ? { caller: deps.callerAgent, ...boundaryTargets, ...(boundaryTargets.kind === 'call' && deps.callerUnattended ? { unattended: true } : {}) }
      : null;
    decision = !op
      ? { action: 'block', source: 'exposure' }
      : config.KORTIX_AGENT_RULES === false
        ? // The kill switch (config.ts): people-only stays refused; the in-process call checks the list.
          decideListOnly(op.operation, input.agentGrant ?? null)
        : decideKortixOperation({
          operation: op.operation,
          grant: input.agentGrant ?? null,
          projectPolicies,
          setPolicies: policySet ? (setPolicies ?? null) : undefined,
          connectorPolicies,
          trust,
          // A rule names the request's fields: parameters, and the body's own keys.
          args: kortixRuleArgs(executionArgs),
          argsAvailable: true,
          ...(boundary ? { boundary } : {}),
        });
  } else {
    decision = resolveEffectiveRule({
      fullPath,
      relPath: input.actionPath,
      projectPolicies,
      connectorPolicies,
      setPolicies: setPolicies ?? undefined,
      setMissing,
      risk: action.risk,
      defaultMode,
      sensitive: connector.sensitive,
      // Rules may also condition on the ARGUMENTS ("only to these addresses"),
      // so the engine needs the real payload. This is the post-context-injection
      // form — the same args the call will actually execute with — so a rule
      // can't be dodged by a field the gateway fills in later.
      args: executionArgs,
      argsAvailable: true,
    });
    // On any other connector an untrusted session's write asks, except a reply
    // through a channel connector (the thread the session answers).
    if (trust === 'untrusted' && decision.action !== 'block' && action.risk !== 'read' && connector.provider !== 'channel') {
      decision = { action: 'require_approval', source: 'untrusted' };
    }
  }
  // Audit keys naming the set that decided: the agent, the set, the manifest
  // commit the grant came from. Omitted when a project rule, a base rule,
  // `sensitive` or `default_mode` decided, so no surface credits the set.
  const setDetails =
    policySet && decision.source === 'policy_set'
      ? { policy_set: policySet.name, agent: policySet.agent, manifest_commit: policySet.manifestCommit }
      : {};
  if (decision.action === 'block') {
    await audit(
      deps,
      input,
      connector,
      'denied',
      action.risk,
      {
        reason: setMissing ? 'policy_set_missing' : decision.source === 'untrusted' ? 'untrusted_session' : 'policy_block',
        policy_source: decision.source,
        ...setDetails,
        args_preview_complete: argsPreviewDetails.complete,
        // A block is only auditable if you can see WHAT was blocked — otherwise
        // "denied gmail.send_email" can't be told apart from a false positive.
        args_preview: argsPreview,
      },
      requestDigest,
    );
    if (decision.source === 'untrusted') {
      return {
        status: 'denied',
        reason: 'untrusted_session',
        message: `This session read a message from someone outside the workspace, so it may not run ${input.connectorSlug}.${input.actionPath}. A person in the workspace can do it.`,
      };
    }
    if (!policySet || decision.source !== 'policy_set') return { status: 'denied', reason: 'policy_block' };
    return {
      status: 'denied',
      reason: setMissing ? 'policy_set_missing' : 'policy_block',
      message: setMissing
        ? `Agent "${policySet.agent}" is assigned policy set "${policySet.name}", which connector "${input.connectorSlug}" does not define. Every call on this connector is blocked for this agent until the set exists or the assignment changes in kortix.yaml.`
        : `Blocked by policy set "${policySet.name}" of agent "${policySet.agent}" on connector "${input.connectorSlug}".`,
      policySet: policySet.name,
      agent: policySet.agent,
    };
  }
  if (decision.action === 'require_approval') {
    // The Kortix connector carries JSON only. These upload bytes are never
    // held, so their parameters alone cannot produce a runnable call.
    if (isKortix && ['dictation.transcribe', 'sessions.attachments.create', 'drives.files.content.set', 'attachments.chunks.upload'].includes(input.actionPath)) {
      const reason = 'approval_replay_unsupported';
      const message = input.actionPath === 'dictation.transcribe'
        ? 'Dictation cannot run after approval: the recording is not stored for replay. A person can transcribe it directly, or allow the operation before sending a new clip.'
        : input.actionPath === 'drives.files.content.set'
          ? 'Drive file uploads cannot run after approval: the file is not stored for replay. A person can upload it directly, or allow the operation before sending a new file.'
          : input.actionPath === 'attachments.chunks.upload'
            ? 'Attachment chunks cannot run after approval: the bytes are not stored for replay. A person can upload them directly, or allow the operation before sending a new chunk.'
            : 'Session attachment uploads cannot run after approval: the file is not stored for replay. A person can upload it directly, or allow the operation before sending a new file.';
      await audit(deps, input, connector, 'denied', action.risk, { reason }, requestDigest);
      return { status: 'denied', reason, message };
    }
    // SESSION-WIDE GRANTS ARE NO LONGER HONOURED.
    //
    // "Allow for this session" / "Allow everything" used to let one click
    // pre-authorise every later call of a tool, whatever its arguments — so a
    // mail send approved for one recipient silently covered a send to any
    // other. The gate has to see each call, because the ARGUMENTS are what
    // make a call safe or not, and they change per call.
    //
    // Deliberately dropped at the ENFORCEMENT point, not just in the UI: rows
    // written before this change still exist in session_tool_approvals, and
    // reading them would keep those old grants silently bypassing the gate.
    // Historical session grants remain in the ledger for audit only. No
    // runtime dependency can consult them for authorization.
    //
    // Approval carry-over claims one human approval for the exact request
    // digest after the decision callback asks the session to continue. The
    // approved held run brings its own verified approval instead.
    const carriedOver = heldVerdict
      ? heldVerdict
      : deps.consumeApprovedExecution
      ? await deps.consumeApprovedExecution({
          sessionId: input.sessionId ?? null,
          actingUserId: input.subject.userId,
          connectorId: connector.connectorId,
          // The audit-row form (see audit() below), NOT the relative form.
          actionPath: `${input.connectorSlug}.${input.actionPath}`,
          requestDigest,
        })
      : false;
    // Content binding: an approval given for enriched content (a draft's
    // recipients and body) covers that content only. Re-read it; a change or
    // a failed read asks again instead of running. An approval given while the
    // content could not be read is re-read too: content that is now readable
    // asks again so a human sees it; still unreadable, the approver's informed
    // decision stands. The claim above already consumed the approval.
    const enricher = (deps.approvalEnrichers ?? APPROVAL_ENRICHERS)[
      enricherKey(connector, action.binding, input.actionPath)
    ] as ApprovalEnricher | undefined;
    const enrich = async (): Promise<ResolvedPreview | null> =>
      enricher
        ? resolveApprovalPreview(enricher, { deps, input, connector, binding: action.binding, args: executionArgs })
        : null;
    const approved = typeof carriedOver === 'object' ? carriedOver : null;
    let resolved: ResolvedPreview | null = null;
    let contentChanged = false;
    if (approved?.resolvedDigest) {
      resolved = await enrich();
      contentChanged =
        !resolved || !('resolved_digest' in resolved) || resolved.resolved_digest !== approved.resolvedDigest;
    } else if (approved?.resolvedError && enricher) {
      resolved = await enrich();
      contentChanged = resolved !== null && 'resolved_digest' in resolved;
    }
    if (carriedOver && !contentChanged) {
      await audit(deps, input, connector, 'ok', action.risk, {
        reason: heldVerdict ? 'approved_hold' : 'approval_carryover',
        policy_source: decision.source,
        ...setDetails,
      });
    } else {
      // Older clients can pass an existing id. Preserve that row instead of
      // stacking another one, but never poll it. New clients make one request
      // and wait for the server-side session callback.
      const reason = contentChanged ? 'content_changed' : 'policy_require_approval';
      const reuseExisting =
        !contentChanged && input.approvalExecutionId && deps.isPendingApprovalExecution
          ? await deps.isPendingApprovalExecution({
              executionId: input.approvalExecutionId,
              projectId: input.projectId,
              sessionId: input.sessionId ?? null,
              actingUserId: input.subject.userId,
              connectorId: connector.connectorId,
              actionPath: `${input.connectorSlug}.${input.actionPath}`,
              requestDigest,
            })
          : false;
      // An agent repeat of a call that is already held, queued or running
      // gets that gate back: one human decision runs at most one call.
      const findOpenHeld = () =>
        deps.findOpenHeldExecution
          ? deps.findOpenHeldExecution({
              projectId: input.projectId,
              sessionId: input.sessionId ?? null,
              actingUserId: input.subject.userId,
              connectorId: connector.connectorId,
              actionPath: `${input.connectorSlug}.${input.actionPath}`,
              requestDigest,
            })
          : Promise.resolve(null);
      const openHeld = !reuseExisting && !contentChanged && !input.heldApproval ? await findOpenHeld() : null;
      if (openHeld) {
        return {
          status: 'pending_approval',
          reason,
          executionId: openHeld,
          retryable: false,
          ...(await approvalExtras(openHeld, true)).forCaller,
          approvalInstructions: heldCallRepeatInstructions({
            projectId: input.projectId,
            executionId: openHeld,
            sessionId: input.sessionId ?? null,
          }),
          runsOnApproval: true,
        };
      }
      // Only a new row reads the content. Never blocks or fails the hold: a
      // slow or failed read is recorded as `resolved_error`. Only an action
      // with an enricher carries these keys.
      if (!reuseExisting) resolved ??= await enrich();
      const executionId =
        (reuseExisting ? input.approvalExecutionId : null) ??
        (await audit(
          deps,
          input,
          connector,
          'pending_approval',
          action.risk,
          {
            reason,
            policy_source: decision.source,
            ...setDetails,
            args_preview_complete: argsPreviewDetails.complete,
            // WITHOUT THIS the approval prompt can name the tool but not its
            // target — a human was being asked to authorise `gmail.send_email`
            // with no way to see who it emails. Redacted (see args-preview.ts):
            // credential-shaped fields never reach the audit trail.
            args_preview: argsPreview,
            // Reference args (`{draft_id}`) name a target without showing it,
            // so the agent may describe the effect. Unverified by design.
            ...(approvalContext ? { approval_context: approvalContext } : {}),
            ...resolved,
          },
          requestDigest,
          {
            connectorSlug: input.connectorSlug,
            actionPath: input.actionPath,
            // The caller's own args. handleCall injects the email context
            // again on the approved run; stored server ids could be stale.
            args: input.args ?? {},
            approvalContext,
            policySet,
          },
        ));
      // The held insert is best-effort (db-deps-gateway.ts holdCallInput): ask
      // whether THIS gate holds its input, so the instructions match it.
      const held = !!executionId && (await findOpenHeld()) === executionId;
      const { cardUrl, forCaller: extras } = await approvalExtras(executionId, held);
      const cardPosted =
        !reuseExisting && executionId && input.sessionId && deps.postApprovalCard
          ? await postCardWithin(CARD_POST_BUDGET_MS, () =>
              deps.postApprovalCard!({
                projectId: input.projectId,
                sessionId: input.sessionId!,
                executionId,
                actionPath: `${input.connectorSlug}.${input.actionPath}`,
                risk: action.risk,
                resultSummary: {
                  ...(policySet && decision.source === 'policy_set'
                    ? { policy_set: policySet.name, agent: policySet.agent }
                    : {}),
                  args_preview: argsPreview,
                  args_preview_complete: argsPreviewDetails.complete,
                  ...(approvalContext ? { approval_context: approvalContext } : {}),
                  ...resolved,
                },
                approvalUrl: cardUrl ?? null,
              }),
            )
          : false;
      return {
        status: 'pending_approval',
        reason,
        executionId,
        retryable: false,
        ...extras,
        // The human decides on the card in their thread; a pasted link next
        // to it would only duplicate the request.
        ...(cardPosted
          ? {
              approvalInstructions: `${CARD_POSTED}${
                held
                  ? `. ${heldRunRule({ projectId: input.projectId, executionId: executionId!, sessionId: input.sessionId ?? null })}`
                  : ` — Kortix resumes the session after approve or deny. ${APPROVAL_RERUN_RULE}`
              }${approvalContext ? '' : CONTEXT_HINT}`,
            }
          : {}),
        ...(held ? { runsOnApproval: true } : {}),
      };
    }
  }
  return null;
}

/**
 * Execute an authorized call on its provider and audit the outcome. Attachment
 * claims are completed on success and released on every failure.
 */
async function runConnectorAction(
  deps: GatewayDeps,
  input: CallInput,
  connector: GatewayConnector,
  action: GatewayAction,
  fullPath: string,
  executionArgs: Record<string, unknown>,
  executionSecret: string | null,
  channelGate: ChannelReadGate | null,
  channelWrite: ChannelWriteGate | null,
): Promise<CallResult> {
  let attachmentClaim: Awaited<ReturnType<ConnectorAttachmentStore['claimForEmail']>> | null = null;
  let attachmentRefs: ReturnType<typeof findAttachmentRefs> = [];
  try {
    // `{ "$kortix_attachment": id }` references. The bytes are resolved only
    // into the provider-bound copy of the arguments, below.
    const isEmailChannel = connector.provider === 'channel' && connector.platform === 'email';
    attachmentRefs = findAttachmentRefs(executionArgs);
    if (
      attachmentRefs.length > 0 &&
      (connector.provider === 'composio' || connector.provider === 'computer')
    ) {
      // These runners take provider-native file inputs. Forwarding the
      // reference would deliver the message without its file.
      throw new Error(
        `connector_attachments_unsupported: ${connector.provider} connectors do not accept Kortix attachments` +
          (connector.provider === 'composio' ? '; pass a public https URL in the file field instead' : ''),
      );
    }

    // Computers (Agent Computer Tunnel): the generic resolver chose the
    // account; its machine receives the call through the shared tunnel core.
    if (connector.provider === 'computer') {
      return await runComputerCall(deps, input, connector, action, executionArgs, fullPath);
    }

    // One deadline for the upstream request. The race answers the caller;
    // the signal also closes the socket of an http-family request.
    const deadline = callTimeoutMs(deps);
    const signal = AbortSignal.timeout(deadline);
    const withDeadline = <T>(work: Promise<T>) => withTimeout(work, deadline, UPSTREAM_TIMEOUT);
    let result: ExecResult;
    if (connector.provider === 'app') {
      // A workspace App connector: the App runs the action; the account's credential travels with this one call.
      if (!deps.callAppAction || !connector.app || action.binding.kind !== 'app') throw new Error('connector_app_unavailable: this App connector cannot run actions here');
      result = await withDeadline(deps.callAppAction({
        projectId: input.projectId,
        app: connector.app,
        action: action.binding.action,
        args: executionArgs,
        account: { label: connector.connectionLabel ?? null, credential: executionSecret },
      }));
    } else if (connector.provider === 'composio') {
      result = await withDeadline(runComposioAction(deps, input, connector, action.binding, executionArgs, action.inputSchema, signal));
    } else {
      let providerArgs =
        connector.provider === 'channel'
          ? withChannelDefaults(connector.platform ?? '', input.actionPath, executionArgs)
          : executionArgs;
      // An agent's Slack post: Markdown text → mrkdwn plus rendered blocks,
      // agent blocks sanitized (channels/slack/outgoing.ts). With or without a session.
      const unshapedArgs = providerArgs;
      if (connector.provider === 'channel' && connector.platform === 'slack') {
        providerArgs = shapeSlackPostArgs(input.actionPath, providerArgs);
      }
      if (
        connector.provider === 'channel' &&
        connector.platform === 'slack' &&
        input.actionPath === 'send_message' &&
        input.sessionId &&
        typeof executionSecret === 'string' &&
        deps.slackAuthor
      ) {
        const author = await deps
          .slackAuthor({ projectId: input.projectId, sessionId: input.sessionId, token: executionSecret })
          .catch(() => null);
        if (author) providerArgs = { ...providerArgs, ...author };
      }
      // A reply into the session's open Slack turn thread is that turn's
      // answer: it carries the turn's buttons (closeTurnAnsweredInThread).
      const replyThreadTs = typeof unshapedArgs.thread_ts === 'string' ? unshapedArgs.thread_ts : '';
      const replyChannel = typeof unshapedArgs.channel === 'string' ? unshapedArgs.channel : '';
      if (
        connector.provider === 'channel' &&
        connector.platform === 'slack' &&
        input.actionPath === 'send_message' &&
        input.sessionId &&
        replyThreadTs &&
        replyChannel &&
        deps.slackTurnFooter
      ) {
        const footer = await deps
          .slackTurnFooter({ sessionId: input.sessionId, channel: replyChannel, threadTs: replyThreadTs })
          .catch(() => null);
        if (footer) providerArgs = withSlackFooter(providerArgs, unshapedArgs, footer as SlackBlock[]);
      }
      const scope = {
        accountId: input.accountId,
        projectId: input.projectId,
        sessionId: input.sessionId ?? null,
        userId: input.subject.userId,
      };
      if (isEmailChannel) {
        // The Email channel sends files by signed URL: references become the
        // channel's own `{ attachment_id }` handles, then the URL claim runs.
        const emailArgs =
          attachmentRefs.length > 0
            ? emailChannelAttachmentArgs(executionArgs, attachmentRefs)
            : executionArgs;
        if (!deps.attachmentStore && hasAttachmentHandles(emailArgs)) {
          throw new Error('connector_attachment_transport_unavailable');
        }
        if (deps.attachmentStore) {
          attachmentClaim = await deps.attachmentStore.claimForEmail(scope, emailArgs);
          providerArgs = attachmentClaim.args;
        }
        providerArgs = await toResendEmailArgs(input.actionPath, providerArgs);
      } else if (attachmentRefs.length > 0) {
        if (!deps.attachmentStore?.claimInline) {
          throw new Error('connector_attachment_transport_unavailable');
        }
        const claim = await deps.attachmentStore.claimInline(scope, [
          ...new Set(attachmentRefs.map((ref) => ref.attachmentId)),
        ]);
        // Record the claim before resolving, so a shape refusal releases it.
        attachmentClaim = {
          args: executionArgs,
          claimToken: claim.claimToken,
          attachmentIds: claim.attachmentIds,
        };
        providerArgs = resolveAttachmentRefs(
          executionArgs,
          action.inputSchema,
          attachmentRefs,
          claim.files,
        );
      }
      const appAuthorization = await appAuthorizationForCall(deps, input, connector, action.binding);
      const runAction = () =>
        withDeadline(
          executeCall({
            binding: action.binding,
            baseUrl: connector.baseUrl,
            auth: connector.auth,
            headers: connector.headers,
            secret: executionSecret,
            args: providerArgs,
            paramHints: paramHintsFromSchema(action.inputSchema),
            appAuthorization,
            fetchImpl: (url, init) => deps.fetchImpl(url, { ...init, signal, maxResponseBytes: MAX_UPSTREAM_RESPONSE_BYTES }),
          }),
        );
      markTiming('exec');
      result = await runAction();
      markTiming('exec-end');
      // Slack refused the post's blocks (rendered or the agent's): post the
      // same text without them, once, so the message still lands. Only a
      // refusal of the payload proves nothing was posted.
      if (
        connector.provider === 'channel' &&
        connector.platform === 'slack' &&
        input.actionPath === 'send_message' &&
        Array.isArray(providerArgs.blocks) &&
        isSlackBlockRejection(slackError(result.data), providerArgs.blocks)
      ) {
        const retry = withoutSlackBlocks(providerArgs, unshapedArgs);
        if (typeof retry.text === 'string' && retry.text.trim()) {
          providerArgs = retry;
          result = await runAction();
        }
      }
      // A read of a public channel the bot is not in: join it, then read
      // again, once. The join is its own call through this whole gateway: the
      // write gate (never another workspace's channel), this agent's rules for
      // `join_channel` (allow runs it, ask returns the approval, block
      // refuses) and its own audit row. The read repeats only after a join
      // that ran. A private channel answers `channel_not_found` and stays
      // closed until a person invites the bot.
      if (
        connector.provider === 'channel' &&
        connector.platform === 'slack' &&
        action.risk === 'read' &&
        slackError(result.data) === 'not_in_channel' &&
        typeof providerArgs.channel === 'string'
      ) {
        const joined = await handleCall(deps, {
          ...input,
          actionPath: 'join_channel',
          args: { channel: providerArgs.channel },
          // The read's own approval and held run name the read, not the join.
          approvalExecutionId: null,
          heldApproval: null,
          approvalContext: `Join the channel to read it (${input.actionPath}).`,
        });
        if (joined.status === 'ok') result = await runAction();
        else if (joined.status === 'pending_approval') return joined;
      }
      // Email `send_message` created a draft: send it now, as one action.
      const draftId =
        result.ok && isEmailChannel && input.actionPath === 'send_message' ? createdDraftId(result.data) : null;
      if (draftId) {
        result = await withDeadline(
          executeCall({
            binding: { kind: 'http', method: 'POST', path: '/inboxes/{inbox_id}/drafts/{draft_id}/send' },
            baseUrl: connector.baseUrl,
            auth: connector.auth,
            headers: connector.headers,
            secret: executionSecret,
            args: { inbox_id: providerArgs.inbox_id, draft_id: draftId },
            fetchImpl: (url, init) => deps.fetchImpl(url, { ...init, signal, maxResponseBytes: MAX_UPSTREAM_RESPONSE_BYTES }),
          }),
        );
      }
      // Channel platforms (Slack) reply HTTP 200 with an `{ ok:false, error }`
      // envelope on failure. Surface that as a real error so the agent gets the
      // cause (matching the in-sandbox CLI, which throws on `!ok`).
      if (connector.provider === 'channel') result = mapChannelEnvelope(result);
      // A list can hold other projects' conversations, and a thread read can
      // answer with a different thread: the gate sees the answer first.
      const scoped = result.ok && channelGate ? await channelGate.answer(result.data) : null;
      if (scoped && 'refusal' in scoped) {
        if (attachmentClaim?.claimToken) {
          await deps.attachmentStore
            ?.releaseClaim(attachmentClaim.claimToken, attachmentClaim.attachmentIds)
            .catch(() => {});
        }
        const { reason, message } = scoped.refusal;
        await audit(deps, input, connector, 'denied', action.risk, { reason, message });
        return { status: 'denied', reason, message };
      }
      if (scoped) result = { ...result, data: scoped.data };
      // A post that Slack delivered somewhere other than the conversation that
      // was checked (it resolved a name) is taken back, then refused.
      const misfire = result.ok && channelWrite ? channelWrite.misfire(result.data) : null;
      if (misfire) {
        const undone = misfire.undo
          ? await withDeadline(executeCall({
              binding: { kind: 'http', method: 'POST', path: misfire.undo.path },
              baseUrl: connector.baseUrl,
              auth: connector.auth,
              headers: connector.headers,
              secret: executionSecret,
              args: misfire.undo.args,
              fetchImpl: (url, init) => deps.fetchImpl(url, { ...init, signal }),
            }))
              .then((undo) => mapChannelEnvelope(undo).ok)
              .catch(() => false)
          : false;
        const { reason } = misfire.refusal;
        const message = `${misfire.refusal.message} ${undone ? 'Kortix removed it.' : 'Kortix could not remove it: delete it in Slack.'}`;
        await audit(deps, input, connector, 'denied', action.risk, { reason, message, removed: undone });
        return { status: 'denied', reason, message };
      }
    }
    const markedRejected = Boolean(connector.connectionMetadata?.credential_rejected_at);
    const credentialRejected = await rejectedCredentialAccount(deps, connector, result, markedRejected);
    if (connector.connectionId && (credentialRejected ? !markedRejected : markedRejected && result.ok)) {
      await deps.markCredentialRejected?.(connector.connectionId, Boolean(credentialRejected)).catch(() => {});
    }
    if (result.ok) {
      if (attachmentClaim?.claimToken) {
        await deps.attachmentStore
          ?.completeClaim(attachmentClaim.claimToken, attachmentClaim.attachmentIds)
          .catch((error) => {
            logger.error('[connector] attachment completion failed after provider success', {
              error: error instanceof Error ? error.message : String(error),
              attachment_count: attachmentClaim?.attachmentIds.length ?? 0,
            });
          });
      }
      await audit(deps, input, connector, 'ok', action.risk, {
        http_status: result.status,
        ...(attachmentClaim?.attachmentIds.length
          ? { attachment_count: attachmentClaim.attachmentIds.length }
          : {}),
      });
      const named = await withSlackAuthorNames(deps, input, connector, executionSecret, result.data);
      const data = await withSlackThreadBinding(deps, input, connector, executionArgs, named);
      return {
        status: 'ok',
        data,
        risk: action.risk,
        account: gatewayConnectorAccount(connector),
        binding: action.binding.kind,
        upstreamStatus: result.status,
        ...callOutput(action.binding.kind, data, executionSecret),
      };
    }
    if (attachmentClaim?.claimToken) {
      await deps.attachmentStore
        ?.releaseClaim(attachmentClaim.claimToken, attachmentClaim.attachmentIds)
        .catch(() => {});
    }
    // An upstream that echoes the rejected body would echo the file's base64.
    const upstream = upstreamReason(result);
    const reason =
      credentialRejected +
      teamsReadConsentHint(connector, result) +
      (attachmentRefs.length > 0 ? redactInlineBytes(upstream) : upstream);
    await audit(deps, input, connector, 'error', action.risk, {
      http_status: result.status,
      ...(credentialRejected ? { error_code: CREDENTIAL_REJECTED } : {}),
      reason: reason.slice(0, 500),
    });
    // The message carries no per-call identifier: the sweep's `infra:log` key
    // hashes the normalized message, so an action path in the text split one
    // provider-side failure class (a Composio-edge WAF block) into one key —
    // and one Linear issue — per action variant (KRTX-4512/KRTX-4722/KRTX-4759).
    // The path rides in the `connector_action` field instead, still queryable
    // in Better Stack (`JSONExtractString(raw,'connector_action')`).
    const message = `[connector] call failed (upstream ${result.status}): ${reason.slice(0, 500)}`;
    const logContext = { connector_action: fullPath };
    const edgeRefused =
      connector.provider === 'composio' &&
      result.status === 403 &&
      typeof result.data === 'string' &&
      result.data.startsWith(COMPOSIO_UPSTREAM_UNAVAILABLE);
    if (connector.provider === 'composio' && result.status === 400) logger.debug(message, logContext);
    else if (
      edgeRefused
        ? shouldLogUpstreamWarn(`${fullPath}#edge-refused`, EDGE_REFUSED_WARN_INTERVAL_MS)
        : shouldLogUpstreamWarn(fullPath, UPSTREAM_WARN_INTERVAL_MS)
    ) logger.warn(message, logContext);
    // A suppressed repeat still lands at debug: prod (LOG_LEVEL=info) never
    // ships it, a developer debugging the retry path still sees every failure.
    else logger.debug(message, logContext);
    return {
      status: 'error',
      reason,
      binding: action.binding.kind,
      upstreamStatus: result.status,
      ...(result.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: result.retryAfterSeconds }),
    };
  } catch (e) {
    if (attachmentClaim?.claimToken) {
      await deps.attachmentStore
        ?.releaseClaim(attachmentClaim.claimToken, attachmentClaim.attachmentIds)
        .catch(() => {});
    }
    const reason = isTimeout(e)
      ? `${UPSTREAM_TIMEOUT}: ${fullPath} did not answer within ${callTimeoutMs(deps) / 1000} s. ` +
        'The call may still have run upstream: check its effect before you repeat a write.'
      : (e as Error).message;
    await audit(deps, input, connector, 'error', action.risk, {
      reason: reason.slice(0, 500),
    });
    logger.warn(`[connector] ${fullPath} threw: ${reason.slice(0, 500)}`);
    return { status: 'error', reason, binding: action.binding.kind };
  }
}

/** Run a call on a paired computer through the tunnel and audit the outcome. */
async function runComputerCall(
  deps: GatewayDeps,
  input: CallInput,
  connector: GatewayConnector,
  action: GatewayAction,
  executionArgs: Record<string, unknown>,
  fullPath: string,
): Promise<CallResult> {
  if (action.binding.kind !== 'tunnel') {
    throw new Error(`computer connector has unexpected binding kind "${action.binding.kind}"`);
  }
  if (!deps.executeComputerCall) throw new Error('computer runner not wired');
  const outcome = connector.connectionTunnelId
    ? await deps.executeComputerCall({
        tunnelId: connector.connectionTunnelId,
        accountId: input.accountId,
        projectId: input.projectId,
        sessionId: input.sessionId ?? null,
        actorUserId: input.subject.userId,
        method: action.binding.method,
        args: executionArgs,
      })
    : ({
        ok: false,
        kind: 'computer_unpaired',
        message: 'This computer was unpaired. Pair it again to use it.',
      } as const);
  if (outcome.ok) {
    await audit(deps, input, connector, 'ok', action.risk, {
      method: action.binding.method,
    });
    return {
      status: 'ok',
      data: outcome.data,
      risk: action.risk,
      account: gatewayConnectorAccount(connector),
      binding: 'tunnel',
      output: outcome.data,
      upstreamStatus: null,
    };
  }
  await audit(deps, input, connector, 'error', action.risk, {
    reason: outcome.kind,
    message: outcome.message.slice(0, 500),
  });
  if (outcome.kind !== 'error') {
    return { status: 'error', reason: `${outcome.kind}: ${outcome.message}`, binding: 'tunnel' };
  }
  logger.warn(`[connector] ${fullPath} computer call failed: ${outcome.message.slice(0, 500)}`);
  return { status: 'error', reason: outcome.message, binding: 'tunnel' };
}


function hasAttachmentHandles(args: Record<string, unknown>): boolean {
  if (!Array.isArray(args.attachments)) return false;
  return args.attachments.some(
    (value) =>
      value != null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      typeof (value as Record<string, unknown>).attachment_id === 'string',
  );
}

/**
 * After a session posts to Slack, bind the thread to that session: the new
 * message's own `ts` for a top-level post, `thread_ts` for a reply. The
 * session comes from the caller's token (never the request body), so a post
 * can only route replies to the session that made it. A bind failure never
 * fails the delivered message; the agent sees it in `thread_binding`.
 */
async function withSlackThreadBinding(
  deps: GatewayDeps,
  input: CallInput,
  connector: GatewayConnector,
  args: Record<string, unknown>,
  data: unknown,
): Promise<unknown> {
  if (
    !deps.bindSlackThread ||
    !input.sessionId ||
    connector.provider !== 'channel' ||
    connector.platform !== 'slack' ||
    input.actionPath !== 'send_message' ||
    !data ||
    typeof data !== 'object'
  ) {
    return data;
  }
  const posted = data as { ts?: unknown; channel?: unknown };
  const threadTs = typeof args.thread_ts === 'string' && args.thread_ts ? args.thread_ts : posted.ts;
  const channel = typeof posted.channel === 'string' && posted.channel ? posted.channel : args.channel;
  if (typeof threadTs !== 'string' || typeof channel !== 'string') return data;
  const threadBinding = await deps
    .bindSlackThread({ projectId: input.projectId, sessionId: input.sessionId, channel, threadTs })
    .catch((error) => {
      logger.warn('[connector] slack thread bind failed after a delivered post', {
        error: error instanceof Error ? error.message : String(error),
      });
      return { bound: false, thread_ts: threadTs, reason: 'bind_failed' };
    });
  if (typeof args.thread_ts === 'string' && args.thread_ts && deps.slackReplyPosted) {
    const postedTs = typeof posted.ts === 'string' ? posted.ts : null;
    await deps.slackReplyPosted({ sessionId: input.sessionId, channel, threadTs, postedTs }).catch((error) => {
      logger.warn('[connector] slack turn not closed after its reply', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
  return { ...data, thread_binding: threadBinding };
}

/** Slack reads that answer with messages. */
const SLACK_MESSAGE_READS: ReadonlySet<string> = new Set(['get_history', 'get_thread']);

/**
 * A Slack history or thread read names each message's author as `user_name`,
 * beside the `user` id the agent still operates with. Slack answers with ids
 * only, and an agent that reads ids answers with ids. Runs after the read-scope
 * gate, on the messages the agent may see. A failed lookup returns the read
 * unchanged.
 */
async function withSlackAuthorNames(
  deps: GatewayDeps,
  input: CallInput,
  connector: GatewayConnector,
  token: string | null,
  data: unknown,
): Promise<unknown> {
  if (
    !deps.nameSlackUsers ||
    !token ||
    connector.provider !== 'channel' ||
    connector.platform !== 'slack' ||
    !SLACK_MESSAGE_READS.has(input.actionPath) ||
    !data ||
    typeof data !== 'object'
  ) {
    return data;
  }
  const messages = (data as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return data;
  const authorOf = (message: unknown): string | null => {
    const user = message && typeof message === 'object' ? (message as { user?: unknown }).user : null;
    return typeof user === 'string' && user ? user : null;
  };
  const userIds = [...new Set(messages.map(authorOf).filter((id): id is string => id !== null))];
  if (userIds.length === 0) return data;
  const names = await deps.nameSlackUsers({ projectId: input.projectId, token, userIds }).catch((error) => {
    logger.warn('[connector] slack author names failed (non-fatal)', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  });
  if (!names || names.size === 0) return data;
  return {
    ...data,
    messages: messages.map((message) => {
      const name = names.get(authorOf(message) ?? '');
      return name ? { ...(message as Record<string, unknown>), user_name: name } : message;
    }),
  };
}

/**
 * Slack-style envelope: the Web API returns HTTP 200 even on failure, with the
 * real outcome in `{ ok: boolean, error? }`. Map `ok:false` to a failed
 * ExecResult so the gateway's normal error path surfaces the cause.
 */
/** A Slack `{ ok:false, error }` answer's error code; null for a success or another shape. */
function slackError(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const body = data as { ok?: unknown; error?: unknown };
  if (body.ok !== false) return null;
  return typeof body.error === 'string' ? body.error : 'unknown_error';
}

function mapChannelEnvelope(result: ExecResult): ExecResult {
  const data = result.data as { ok?: unknown } | null;
  if (result.ok && data && typeof data === 'object' && data.ok === false) {
    return { ...result, ok: false };
  }
  return result;
}

/**
 * Surface the real upstream cause to the agent: string bodies verbatim (e.g. a
 * Composio tool error message), structured bodies as a status-prefixed
 * JSON excerpt — never a bare opaque status code.
 */
function upstreamReason(result: ExecResult): string {
  if (typeof result.data === 'string' && result.data) return result.data;
  if (result.data != null) {
    try {
      const body = JSON.stringify(result.data);
      if (body && body !== '{}' && body !== 'null' && body !== '[]') {
        return `upstream_${result.status}: ${body.slice(0, 2000)}`;
      }
    } catch {
      /* unserializable body — fall through to the bare status */
    }
  }
  return `upstream_${result.status}`;
}

const CREDENTIAL_REJECTED = 'credential_rejected';

/**
 * An upstream 401 to the credential Kortix stored for this account: the key
 * expired, was revoked, or is wrong. The bare upstream body (`api_key_expired`)
 * reads like a Kortix auth failure, so name the account and the fix. Empty
 * for any other result, and for a channel: it sends the platform install
 * token, not an account credential. A later ok call clears the mark, so one
 * stray 401 does not leave a working account flagged.
 */
async function rejectedCredentialAccount(
  deps: GatewayDeps,
  connector: GatewayConnector,
  result: ExecResult,
  markedRejected: boolean,
): Promise<string> {
  if (result.status !== 401 || !connector.hasAuth || !connector.connectionId || connector.provider === 'channel') {
    return '';
  }
  const label = connector.connectionLabel || connector.connectionId;
  const kind = await deps.credentialKind?.(connector.connectionId).catch(() => null);
  let fix: string;
  if (kind === 'secret') {
    fix =
      'A project member replaces it in Connectors, or runs ' +
      `\`kortix connectors connections credential ${connector.connectionId} -\` with the new value on stdin.`;
  } else if (!kind && connector.authSecret) {
    fix = `A project member replaces the value of the project secret ${connector.authSecret} in Secrets.`;
  } else if (kind?.startsWith('oauth2_')) {
    // OAuth refreshes the token before expiry, so its 401 means the grant was revoked.
    fix = `A project member signs in to account "${label}" again in Connectors.`;
  } else {
    fix = 'A project member replaces or reconnects it in Connectors.';
  }
  return (
    `${CREDENTIAL_REJECTED}: ${connector.slug} rejected the credential stored in account "${label}" (HTTP 401): ` +
    `it expired, was revoked, or is wrong. ${fix} ` +
    (markedRejected ? 'Retrying returns this error until the credential is replaced. ' : '') +
    'Upstream: '
  );
}

/**
 * Teams refuses a read with 403 "… Resource specific consent grants on the
 * request ''" when the Kortix app in that team holds no permission to read its
 * messages: the team added it before the app asked for one, and an update that
 * adds a permission never installs itself (a team owner accepts it). Graph
 * names a permission; this names who fixes it and where. A new app version
 * reaches an organization only through a Teams admin's publish
 * (teams/catalog.ts needs their sign-in).
 */
function teamsReadConsentHint(connector: GatewayConnector, result: ExecResult): string {
  if (connector.provider !== 'channel' || connector.platform !== 'teams' || result.status !== 403) return '';
  const body = typeof result.data === 'string' ? result.data : JSON.stringify(result.data ?? '');
  if (!/Resource specific consent/i.test(body)) return '';
  return (
    'Kortix cannot read messages in this team yet: the Kortix app in the team has no permission to read them. ' +
    'A team owner updates the app in Teams (the team → ⋯ → Manage team → Apps → Update) and accepts the new permission. ' +
    'If no update is offered, a Teams admin first publishes the latest app from the Kortix workspace ' +
    '(Connectors → Channels → Microsoft Teams). '
  );
}

async function audit(
  deps: GatewayDeps,
  input: CallInput,
  connector: GatewayConnector | null,
  status: ExecutionRecord['status'],
  risk: Risk | null,
  summary: Record<string, unknown> | null,
  requestDigest?: string | null,
  held?: HeldExecutionInput,
): Promise<string | null> {
  try {
    return await deps.recordExecution({
      accountId: input.accountId,
      projectId: input.projectId,
      connectorId: connector?.connectorId ?? null,
      connectionId: connector?.connectionId ?? null,
      actionPath: `${input.connectorSlug}.${input.actionPath}`,
      actingUserId: input.subject.userId,
      sessionId: input.sessionId ?? null,
      status,
      risk,
      requestDigest: requestDigest ?? null,
      // Every row of an approved held run names the gate it ran for.
      resultSummary: input.heldApproval
        ? {
            ...(summary ?? {}),
            approved_execution_id: input.heldApproval.executionId,
            approved_by: input.heldApproval.approvedBy,
          }
        : summary,
      ...(held ? { held } : {}),
    });
  } catch {
    /* auditing must never break the call path */
    return null;
  }
}
