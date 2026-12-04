/**
 * Inbound trigger webhooks: `POST /v1/webhooks/workspaces/:workspaceId/:slug`
 * (canonical, `webhookWorkspacesApp`) and `POST /v1/webhooks/projects/:workspaceId/:slug`
 * (permanent) fire a webhook trigger.
 */
import { triggerSourceEvent } from '../events/producers';
import { readBodyWithinCap } from '../../shared/http-body';
import { emitOne, reopenFailedRuns } from '../events/emit';
import { runHandlersNow } from '../lib/trigger-execution-run';
import { db } from '../../shared/db';
import { getProjectSecretValueForConsumer } from '../secrets';
import { loadProjectTriggers } from '../triggers';
import { invalidateProjectMirror } from '../git';
import { and, eq } from 'drizzle-orm';
import { createRoute, z } from '@hono/zod-openapi';
import { errors, json } from '../../openapi';
import { TriggerFireResultSchema, projectWebhooksApp } from '../lib/app';
import { requestAuditContext } from '../lib/serializers';
import { isUuid } from '../../shared/validate';
import { releaseWebhookDeliveryKey, webhookDeliveryKey } from '../lib/webhook-delivery';
import { ACCOUNT_STATE_FIRE_CODES, PINNED_SESSION_UNAVAILABLE } from '../lib/trigger-fire';
import { recordTriggerRun } from '../trigger-execution-store';
import { extractWebhookToken, githubNativeDelivery, triggerFilterMatches, verifyGithubWebhookSignature, verifyWebhookSignature, verifyWebhookToken, webhookPayload, webhookTimestampProblem } from '../lib/triggers';
import { PROJECT_TRIGGERS_PAUSED_REASON } from '../lib/trigger-scheduler-state';
import {
  validateWebhookSecretConfiguration,
  webhookSecretConfigurationError,
} from '../lib/webhook-secret-policy';
import { consumeProjectWebhookManifestRefreshBudget, consumeProjectWebhookRejectedRunBudget, createProjectWebhookRateLimitMiddleware } from '../../middleware/rate-limit';
import { logger } from '../../lib/logger';
import { bindIntegrationPrincipal } from '../../shared/audit-scope';
import { isRuntimeTriggerSlug, runtimeWebhookSpec } from '../lib/runtime-triggers';
import { workspaceIdParam } from '../../shared/route-params';
import { projectsView } from '../../workspaces/rows';

/**
 * KRTX-4473 (CWE-770): a trigger payload is a few KB, but the handler read the
 * whole body before it verified the signature, so any caller presenting some
 * credential header chose how much this route buffered. Enforced in the handler,
 * not as app middleware: `webhookWorkspacesApp` (the canonical
 * `/workspaces/:workspaceId/:slug` name) rewrites paths and re-registers only
 * the source's routes, so middleware mounted here would not cover it.
 */
export const TRIGGER_INGRESS_MAX_BYTES = 1024 * 1024;

export function registerTriggerWebhooksRoutes(): void {
  projectWebhooksApp.use('/projects/:workspaceId/:slug', createProjectWebhookRateLimitMiddleware());

  projectWebhooksApp.openapi(createRoute({
    method: 'post',
    path: '/projects/{workspaceId}/{slug}',
    tags: ['triggers'],
    summary: 'Fire a webhook trigger',
    description:
      'Authenticated by the trigger secret, not a bearer token: send `X-Kortix-Signature` / `X-Hub-Signature-256` (HMAC-SHA256 of `<X-Kortix-Timestamp>.<raw body>`) with `X-Kortix-Timestamp` (epoch seconds, within 5 minutes) — a missing or stale timestamp is refused, so a captured signature cannot replay — or the secret as `X-Kortix-Token` or `Authorization: Bearer`. A GitHub repository webhook (`X-Hub-Signature-256` over the raw body with `X-GitHub-Event` and `X-GitHub-Delivery`, no Kortix timestamp) verifies on the body; its signature keys the delivery permanently, so it runs once. Every pre-authentication miss answers 401. The JSON body is the payload the prompt template renders.',
    // No body schema: the handler HMACs the raw bytes, so nothing may parse them first.
    request: { params: z.object({ workspaceId: z.string(), slug: z.string() }) },
    responses: {
      200: json(z.object({ status: z.literal('skipped'), reason: z.string() }), 'Accepted, not fired'),
      202: json(TriggerFireResultSchema, 'Queued or fired'),
      // 402: the account has no usable model (no plan-covered managed model, no
      // connected provider key) — the fire gates instead of minting a doomed session.
      // 409: a pinned trigger's session cannot take the prompt (`code: pinned_session_unavailable`).
      ...errors(400, 401, 402, 409, 413, 500),
    },
  }), async (c) => {
    const projectId = workspaceIdParam(c);
    const slug = c.req.param('slug');
    if (!isUuid(projectId)) return c.json({ error: 'Invalid project id' }, 400);
    // A kortix.yaml slug, or a runtime trigger id (`trigger.<hex>`, `automation.<hex>` from before the rename, `reminder.<hex>`).
    if (!/^[a-z0-9][a-z0-9_-]{0,127}$/.test(slug) && !isRuntimeTriggerSlug(slug)) {
      return c.json({ error: 'Invalid trigger slug' }, 400);
    }

    const hasCredentialHeader = Boolean(
      c.req.header('x-kortix-signature') ||
        c.req.header('x-hub-signature-256') ||
        c.req.header('x-kortix-token') ||
        c.req.header('authorization'),
    );
    if (!hasCredentialHeader) {
      return c.json({ error: 'Invalid webhook signature' }, 401);
    }
    // KRTX-4473 (CWE-770): bound the body here, before any project or manifest
    // read, so an oversized delivery costs one bounded read and nothing else.
    // The declared length refuses without reading when the sender states it; a
    // chunked delivery declares none, so the read itself stops at the cap.
    const declaredLength = Number(c.req.header('content-length') ?? 0);
    if (declaredLength > TRIGGER_INGRESS_MAX_BYTES) {
      return c.json({ error: 'Payload too large' }, 413);
    }
    const rawBody = await readBodyWithinCap(c.req.raw, TRIGGER_INGRESS_MAX_BYTES);
    if (rawBody === null) {
      return c.json({ error: 'Payload too large' }, 413);
    }

    const [project] = await db
      .select()
      .from(projectsView)
      .where(and(
        eq(projectsView.projectId, projectId),
        eq(projectsView.status, 'active'),
      ))
      .limit(1);
    // Every pre-authentication miss answers the same 401 as a bad signature, so a
    // caller holding any credential header cannot tell which projects, slugs or
    // secret configurations exist. The reason is logged for the owner.
    const reject = (reason: string, extra?: Record<string, unknown>) => {
      logger.warn('[trigger-webhook] rejected before authentication', { projectId, slug, reason, ...extra });
      return c.json({ error: 'Invalid webhook signature' }, 401);
    };
    if (!project) return reject('project_not_found');

    // Trigger CRUD can commit on another API replica. Refresh this replica's
    // mirror before authentication, but bound the unauthenticated Git work by
    // project. Rotating source IPs cannot force more than one refresh per 30s.
    // A runtime trigger lives in the database only: no manifest read for it.
    // The manifest comes from the project's config store: the config volume
    // for a workspace served from it (no git auth, no mirror), git otherwise
    // (the store resolves the git auth first, as before).
    const spec = isRuntimeTriggerSlug(slug)
      ? await runtimeWebhookSpec(projectId, slug)
      : await (async () => {
          if (consumeProjectWebhookManifestRefreshBudget(projectId)) invalidateProjectMirror(projectId);
          const { specs } = await loadProjectTriggers(project);
          return specs.find((s) => s.slug === slug) ?? null;
        })();
    if (!spec || spec.type !== 'webhook' || !spec.enabled) return reject('trigger_not_found');

    // From here every answer is a run in the trigger's history (KRTX-1743). A
    // delivery refused before its signature verified is kept 7 days, unverified.
    const runPayload = () => ({
      ...webhookPayload((name) => c.req.header(name), rawBody),
      trigger: { slug: spec.slug, type: spec.type, kind: 'git' },
      fired_at: new Date().toISOString(),
    });
    // Not awaited: the write must not make a real trigger's 401 slower than a
    // missing one's. recordTriggerRun never throws.
    const rejectRun = (reason: string, extra?: Record<string, unknown>) => {
      if (consumeProjectWebhookRejectedRunBudget(projectId, slug, reason)) {
        void recordTriggerRun({ projectId, slug, source: 'webhook', spec, payload: runPayload(), verified: false, status: 'rejected', error: reason, now: new Date() });
      }
      return reject(reason, extra);
    };
    if (!spec.secretEnv) {
      return rejectRun('webhook_secret_missing');
    }
    const secret = await getProjectSecretValueForConsumer({
      projectId: project.projectId,
      accountId: project.accountId,
      name: spec.secretEnv,
      consumer: 'connector',
    });
    if (!secret) {
      const configurationError = await validateWebhookSecretConfiguration({
        projectId: project.projectId,
        secretEnv: spec.secretEnv,
      });
      return rejectRun((configurationError ?? webhookSecretConfigurationError('unavailable')).code);
    }

    // Primary auth: HMAC-SHA256 of `<X-Kortix-Timestamp>.<body>`. The timestamp
    // is required, so a captured signature stops verifying once it ages out
    // (KRTX-4098, CWE-294) instead of replaying forever.
    // Fallback, ONLY when no signature header is present: a static shared token in
    // X-Kortix-Token or Authorization, for sources that can't HMAC-sign their body
    // (e.g. Better Stack error webhooks — custom headers / basic auth only). It has
    // no body binding to replay; the refusals answer a 401 like any other.
    const signatureHeader =
      c.req.header('x-kortix-signature') || c.req.header('x-hub-signature-256') || null;
    const timestampHeader = c.req.header('x-kortix-timestamp') ?? null;
    // A GitHub repository webhook signs the body alone; its key is the
    // signature and never frees (lib/webhook-delivery.ts), so it cannot replay.
    const githubNative = githubNativeDelivery((name) => c.req.header(name));
    if (signatureHeader && !githubNative) {
      // 401 like every other miss before authentication, so no existence oracle.
      const timestampProblem = webhookTimestampProblem(timestampHeader);
      if (timestampProblem) return rejectRun(`timestamp_${timestampProblem}`);
    }
    const authed = githubNative
      ? verifyGithubWebhookSignature(rawBody, secret, signatureHeader)
      : signatureHeader
      ? verifyWebhookSignature(rawBody, timestampHeader, secret, signatureHeader)
      : verifyWebhookToken(
          extractWebhookToken(c.req.header('x-kortix-token'), c.req.header('authorization')),
          secret,
        );
    if (!authed) {
      return rejectRun(signatureHeader ? 'signature_mismatch' : 'token_mismatch');
    }
    bindIntegrationPrincipal('project_webhook', {
      accountId: project.accountId,
      projectId: project.projectId,
    });

    (c as any).set('accountId', project.accountId);

    const payload = runPayload();
    const firedAt = new Date();
    // One delivery runs once: keyed on the event when the sender names one,
    // else on the body inside a replay window (projects/lib/webhook-delivery.ts).
    const delivery = webhookDeliveryKey({
      projectId: project.projectId,
      slug: spec.slug,
      header: (name) => c.req.header(name),
      rawBody,
      signatureHeader,
      staticAuthFingerprint: c.req.header('x-kortix-token') ?? c.req.header('authorization') ?? '',
      githubNative,
    });
    // A key whose earlier run dead-lettered, lost its session, or (body-hash
    // keys) aged out of the replay window answers for nothing: free it so
    // this delivery runs instead of replaying that outcome.
    if (!delivery.permanent) await releaseWebhookDeliveryKey(delivery.key, { byEvent: delivery.byEvent });

    // The call is an event (`webhook.received`) and its trigger the bound
    // handler. A delivery the sender names (X-Kortix-Delivery-Id, …) is one
    // event, however often the sender retries it; a body-only delivery is one
    // event per call, and its run is deduped by the fire key inside the replay
    // window. A delivery the trigger's filter refuses is a successful no-op, not
    // an error: the sender must not see a 4xx it would retry (loop-breaking).
    const emitted = await emitOne(
      project.projectId,
      triggerSourceEvent({
        kind: 'webhook',
        slug: spec.slug,
        key: delivery.byEvent ? delivery.key : `${delivery.key}:${firedAt.getTime()}`,
        data: { body: payload.body ?? null, headers: payload.headers ?? null },
      }),
      [{
        spec,
        source: 'webhook',
        payload,
        fireKey: delivery.key,
        runsInline: true,
        skip: triggerFilterMatches(spec, payload) ? null : 'delivery did not match the trigger filter',
      }],
      { now: firedAt },
    );
    let row = emitted.runs.find((run) => run.slug === spec.slug);
    // The sender sent this delivery before. A run that failed, or whose session
    // was deleted, runs again (the sender retried on our error); any other
    // answers with the first run.
    if (emitted.event.deduped && row) [row] = await reopenFailedRuns([row]);
    if (!row || (emitted.event.deduped && row.status !== 'queued')) {
      return c.json({
        status: 'deduped' as const,
        command_id: row?.commandId ?? null,
        session_id: row?.sessionId ?? null,
        deduped: true,
        run_id: row?.executionId ?? null,
        event_id: emitted.event.id,
      }, 202);
    }
    // Run it now, with no retry here: the sender retries on our answer.
    const [run] = await runHandlersNow([row], { retry: false, fire: { request: requestAuditContext(c) } });
    const result = run?.result;
    // Skipped: the filter, a pause (the project's or the account's Pause all
    // triggers, KRTX-1721) or a run cap held it. 200, so a sender that retries
    // on an error does not retry. A paused project acknowledges and does not
    // fire, so a repo deployed to two control planes does not double-fire.
    if (!run || run.outcome === 'skipped') {
      const reason = run?.reason === PROJECT_TRIGGERS_PAUSED_REASON ? 'triggers are paused server-side for this project' : (run?.reason ?? 'skipped');
      return c.json({ status: 'skipped' as const, reason }, 200);
    }
    if (!result || result.status === 'failed') {
      const error = result?.error ?? 'Failed to fire trigger';
      // Model and billing gates are account state, not a server fault: answer
      // the billing gate's convention (402 + a machine-readable code) so the
      // sender can act.
      if (result?.errorCode && ACCOUNT_STATE_FIRE_CODES.has(result.errorCode)) {
        return c.json({ error, code: result.errorCode }, 402);
      }
      // A pinned session that cannot take the prompt: the trigger's setup, not a server fault.
      if (result?.errorCode === PINNED_SESSION_UNAVAILABLE) {
        return c.json({ error, code: result.errorCode }, 409);
      }
      return c.json({ error }, 500);
    }
    return c.json({
      status: result.deduped ? ('deduped' as const) : result.status === 'queued' ? ('queued' as const) : ('fired' as const),
      command_id: result.commandId ?? null,
      session_id: result.sessionId ?? null,
      ...(result.status === 'queued' ? { reason: result.reason ?? null } : {}),
      deduped: result.deduped ?? false,
      run_id: row.executionId,
      event_id: emitted.event.id,
    }, 202);
  });
}
