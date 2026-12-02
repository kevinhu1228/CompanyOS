/**
 * Agent-minted SETUP LINKS — the authenticated half.
 *
 * The in-sandbox agent (its `KORTIX_TOKEN` is a
 * session-scoped PAT, accepted by supabaseAuth) calls these to mint a
 * short-lived link it can hand to a human to (a) enter a project secret value,
 * or (b) 1-click connect a Pipedream app.
 * The link itself is resolved/submitted by the PUBLIC app at /v1/setup-links/*.
 *
 * See ../../setup-links/token.ts for the stateless token model and
 * packages/starter/templates/managed/skills/kortix-system/references/kortix/credentials-and-setup-links.md
 * for the agent-facing flow.
 */
import { auth, errors, json, lenientBody } from '../../openapi';
import { config } from '../../config';
import { createRoute, z } from '@hono/zod-openapi';
import { validateConnectionLabel } from '../../connectors/connection-identity';
import { connectLinkEligibility } from '../../connectors/db-deps';
import { pipedreamConfigured } from '../../connectors/pipedream';
import { composioConfigured } from '../../connectors/composio';
import { mintSetupLink, type SecretFieldSpec } from '../../setup-links/token';
import { mintSecretLink } from '../../setup-links/mint-secret-link';
import { isValidSecretName } from '../secrets';
import { normalizeLoginSites } from '../lib/browser-login-sites';
import { sessionWithheldSecrets, withheldSecretsFix } from '../lib/session-secret-reach';
import { assertProjectCapability, loadProjectForUser, projectCapabilityAllowed } from '../lib/access';
import { projectsApp } from '../lib/app';
import { parseConnectorConnectOwner } from '../lib/connection-access';
import { PROJECT_ACTIONS } from '../../iam';
import { CODEX_AUTH_JSON_SECRET_NAME, normalizeString } from '../lib/serializers';
import { readJsonObject } from '../../shared/http-body';
import { workspaceIdParam } from '../../shared/route-params';
import { llmCredentialTargetOf } from '../../secrets/llm-credential-move';
import { readCustomProviders } from '../../llm-gateway/custom-providers';

function frontendBase(): string {
  return (config.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '');
}

export function registerSetupLinksRoutes(): void {
  // POST /v1/projects/:projectId/secret-requests
  // Mint a link the human opens to enter one or more secret VALUES. The agent
  // never sees the value — only the names it requested. Requires manage (the
  // same gate as POST /secrets).
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/secret-requests',
      tags: ['secrets'],
      summary: 'Create a link where a person enters a secret',
      description:
        'Create a one-time link where a person types secret values. Use it when you need a secret you do not have.',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: { content: { 'application/json': { schema: lenientBody({
            names: z.array(z.string()).optional().openapi({ description: 'Secret names (env vars) the person must enter. Send names or a single name.' }),
            name: z.string().optional().openapi({ description: 'A single secret name. Alternative to names.' }),
            labels: z.record(z.string(), z.any()).optional().openapi({ description: 'Map of secret name to a label shown to the person.' }),
            descriptions: z.record(z.string(), z.any()).optional().openapi({ description: 'Map of secret name to a help text shown to the person.' }),
            scope: z.string().optional().openapi({ description: 'Where the secret applies: `runtime` (default) delivers it to the agent as an environment variable; `connector` keeps it server-side for a connector; `browser` asks for a website login (username and password) that the sandbox browser types into the sign-in page, never shown to the agent; `provider` saves a model provider key (for example `DEEPSEEK_API_KEY`) as a provider key of the workspace, which the Kortix LLM gateway uses and no sandbox receives.' }),
            sites: z.array(z.string()).optional().openapi({ description: 'With `scope: browser`: the hosts the login may be typed on (1 to 10, exact hosts such as `app.example.com`). Required for `browser`.' }),
            expires_in_minutes: z.number().optional().openapi({ description: 'Link lifetime in minutes.' }),
          }) } } },
      },
      responses: {
        200: json(z.any(), 'A secret-entry link'),
        ...errors(400, 404),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const body = await readJsonObject(c);
      // Floor 'read'; project.secret.write is the real gate — the same leaf as
      // POST /secrets. Was 'manage' → project.write, so unchecking secret.write
      // did nothing here.
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_SECRET_WRITE);

      // Accept `names: [...]` or a single `name`.
      const rawNames: unknown[] = Array.isArray(body.names)
        ? body.names
        : body.name != null
          ? [body.name]
          : [];
      const names = rawNames
        .map((n) => normalizeString(n)?.toUpperCase())
        .filter((n): n is string => !!n);
      if (names.length === 0) return c.json({ error: 'names is required (one or more env var names)' }, 400);

      const labels = (body.labels ?? {}) as Record<string, unknown>;
      const descriptions = (body.descriptions ?? {}) as Record<string, unknown>;

      const fields: SecretFieldSpec[] = [];
      const seen = new Set<string>();
      for (const name of names) {
        if (seen.has(name)) continue;
        seen.add(name);
        if (!isValidSecretName(name)) {
          return c.json({ error: `"${name}" is not a valid env var name (A-Z, 0-9, _; max 64 chars)` }, 400);
        }
        if (name.startsWith('KORTIX_')) {
          return c.json({ error: 'KORTIX_* names are reserved for platform/runtime-managed variables' }, 400);
        }
        if (name === CODEX_AUTH_JSON_SECRET_NAME) {
          return c.json({ error: `${CODEX_AUTH_JSON_SECRET_NAME} is managed by ChatGPT subscription onboarding` }, 400);
        }
        fields.push({
          name,
          label: normalizeString(labels[name]) ?? undefined,
          description: normalizeString(descriptions[name]) ?? undefined,
        });
      }

      const requestedScope = normalizeString(body.scope);
      if (
        requestedScope &&
        requestedScope !== 'runtime' &&
        requestedScope !== 'connector' &&
        requestedScope !== 'browser' &&
        requestedScope !== 'provider'
      ) {
        return c.json({ error: 'scope must be "runtime", "connector", "browser" or "provider"' }, 400);
      }
      // Omitted scope is runtime, the same default as POST /secrets: a person
      // asked to store a key for the agent to use, so the agent must receive it.
      // A key only a connector consumes stays server-side through an explicit
      // `scope: "connector"`, which connector tooling always sends.
      const scope =
        requestedScope === 'connector' || requestedScope === 'browser' || requestedScope === 'provider'
          ? requestedScope
          : 'runtime';
      // The model gateway reads a provider key from Models → Providers only,
      // so a `provider` link may name only a provider key.
      const customProviderIds = readCustomProviders(loaded.row.metadata).map((provider) => provider.id);
      const providerKeyOf = (name: string) => {
        const target = llmCredentialTargetOf(name, customProviderIds);
        return target?.kind === 'key' ? target.providerId : null;
      };
      if (scope === 'provider') {
        const notKeys = fields.map((field) => field.name).filter((name) => !providerKeyOf(name));
        if (notKeys.length > 0) {
          return c.json({
            error: `${notKeys.join(', ')} ${notKeys.length === 1 ? 'is' : 'are'} not a model provider key. kortix providers ls --catalog lists the key name of each provider.`,
            code: 'not_a_provider_key',
          }, 400);
        }
      }
      // A website login names the sites it may be typed on. The person sees
      // them on the form before they type the password.
      if (scope === 'browser') {
        const sites = normalizeLoginSites(body.sites);
        if (!sites.ok) return c.json({ error: sites.error }, 400);
        for (const field of fields) field.sites = sites.sites;
      } else if (body.sites !== undefined) {
        return c.json({ error: 'sites applies only to scope "browser"' }, 400);
      }
      const sessionId = (c.get('sessionId') as string | undefined) ?? null;
      const { token, expiresAt } = await mintSecretLink(
        projectId,
        { kind: 'secret', fields, scope, uid: loaded.userId, sid: sessionId },
        { expiresInMinutes: typeof body.expires_in_minutes === 'number' ? body.expires_in_minutes : undefined },
      );

      // A runtime value this session's agent is not granted is saved and then
      // never delivered. Say so now, while the agent can still tell the human the
      // one extra step, instead of after they fill the form and nothing arrives.
      // Only names the agent itself just requested are judged, against its own
      // grant, so this reveals nothing about which secrets exist.
      const requested = fields.map((f) => f.name);
      // A login is granted by name like a runtime secret: say now when this
      // agent will not be able to use it.
      const reach =
        scope !== 'connector' && scope !== 'provider' && sessionId
          ? await sessionWithheldSecrets(sessionId, requested)
          : null;
      // A provider key name on a runtime or connector link is saved as a
      // workspace secret, and the model gateway does not read it. Say so while
      // the agent can still mint the right link. Only `*_API_KEY` names: a
      // provider also claims names such as GITHUB_TOKEN that mean something
      // else in a sandbox.
      const misplaced = scope === 'runtime' || scope === 'connector'
        ? requested.flatMap((name) => {
            const providerId = /_API_KEY$/.test(name) ? providerKeyOf(name) : null;
            return providerId ? [{ name, providerId }] : [];
          })
        : [];
      const providerNotice = misplaced.length
        ? `${misplaced.map((m) => `${m.name} is the key of model provider ${m.providerId}`).join('; ')}. ` +
          `A value saved through this ${scope} link is a workspace secret; the model gateway does not use it. ` +
          `To connect the provider for models, mint the link with --scope provider: ` +
          `kortix secrets request ${misplaced.map((m) => m.name).join(' ')} --scope provider`
        : null;

      return c.json({
        kind: 'secret',
        url: `${frontendBase()}/secret-intake/${token}`,
        names: requested,
        scope,
        ...(scope === 'browser' ? { sites: fields[0]?.sites ?? [] } : {}),
        ...(providerNotice ? { notice: providerNotice } : {}),
        expires_at: new Date(expiresAt).toISOString(),
        ...(reach
          ? {
              agent: reach.agent,
              withheld: reach.withheld,
              withheld_fix: withheldSecretsFix(reach.agent, reach.withheld),
            }
          : {}),
      });
    },
  );

  // POST /v1/projects/:projectId/connect-requests
  // Mint a link the human opens to connect an app in one click. `owner: "me"`
  // (the default) is the caller's own private account: any person who may use
  // the workspace. `owner: "project"` is the shared account: connector write
  // and connections manage. The link is durable for its TTL; the public page
  // mints a FRESH provider token each time it's opened so it never hands out a
  // stale (minutes-old) one.
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/connect-requests',
      tags: ['connectors'],
      summary: 'Create a link where a person connects an app',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: { content: { 'application/json': { schema: lenientBody({
            slug: z.string().openapi({ description: 'Connector slug from the project connectors list.' }),
            owner: z.enum(['me', 'project']).optional().openapi({ description: 'Whose account the link authorizes: me (the caller) or project (shared).' }),
            label: z.string().optional().openapi({ description: 'Suggested name for the new connected account.' }),
            expires_in_minutes: z.number().optional().openapi({ description: 'Link lifetime in minutes.' }),
          }) } } },
      },
      responses: {
        200: json(z.any(), 'A connect link'),
        ...errors(400, 403, 404, 409, 501),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const body = await readJsonObject(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      // WHOSE account the link authorizes is the caller's explicit choice, never
      // derived from the connector (see projects/lib/connection-access.ts) — the
      // old `authorizationStrategy==='user'` branch this replaced is what left a
      // private-only connector with no connect flow anywhere in the product.
      const owner = parseConnectorConnectOwner(body.owner);
      if (!owner) return c.json({ error: 'owner must be "me" or "project"' }, 400);
      if (owner === 'project') {
        // A link that authorizes the SHARED account is administration: the
        // gates of `POST …/connectors/:slug/connect` with `owner: "project"`.
        await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_CONNECTOR_WRITE);
        const mayManage = await projectCapabilityAllowed(
          c,
          loaded.userId,
          loaded.row.accountId,
          projectId,
          PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE,
        );
        if (!mayManage) return c.json({ error: 'Forbidden' }, 403);
      } else if (c.get('authType') === 'service_account') {
        // `me` authorizes the caller's own private account, which is the rule
        // of `POST /connections/me`: any person who may use the workspace
        // (the read floor above). A service account has no account of its own.
        return c.json({ error: 'A service account has no account of its own to connect' }, 403);
      }

      const slug = normalizeString(body.slug);
      if (!slug) return c.json({ error: 'slug is required' }, 400);

      const eligibility = await connectLinkEligibility(projectId, slug);
      // Provider-neutral: a setup link is a hosted authorization page. Composio and
      // Pipedream host theirs; an MCP connector's is Kortix's own OAuth sign-in and
      // needs neither. Gating on Pipedream alone is what sent a Composio connector
      // down the fallback path where the agent pastes a raw provider URL into chat.
      if (
        !(eligibility.ok && eligibility.providerType === 'mcp') &&
        !composioConfigured() &&
        !pipedreamConfigured()
      ) {
        return c.json(
          { error: 'No hosted connector authorization provider is configured on this deployment' },
          501,
        );
      }
      if (!eligibility.ok) {
        // Each reason has a different person and a different fix behind it, and
        // the old single message named the wrong one for two of the three.
        if (eligibility.reason === 'unsupported_provider') {
          return c.json(
            {
              error:
                `"${slug}" is a ${eligibility.providerType} connector, and setup links are hosted ` +
                'authorization pages, which only Composio, Pipedream and one-click MCP sign-in connectors have. It is ' +
                'already on this project — connect it the way that provider is connected rather ' +
                'than adding it to kortix.yaml again.',
              code: 'CONNECTOR_PROVIDER_UNSUPPORTED',
            },
            409,
          );
        }
        if (eligibility.reason === 'kortix_minted') {
          return c.json(
            {
              error:
                `"${slug}" needs no sign-in: Kortix creates each account's credential, and its accounts are ready to call. ` +
                `A person adds another account in Settings → Connectors → ${slug} → Add account.`,
              code: 'CONNECTOR_NEEDS_NO_SIGN_IN',
            },
            409,
          );
        }
        if (eligibility.reason === 'no_app') {
          return c.json(
            {
              error: `"${slug}" is a connector on this project but names no provider app, so no connect link can be built for it.`,
              code: 'CONNECTOR_PIPEDREAM_APP_MISSING',
            },
            409,
          );
        }
        return c.json(
          { error: `"${slug}" is not a connector on this project. Add it to kortix.yaml first.` },
          404,
        );
      }
      const conn = eligibility;
      // `me` authorizes the caller themselves and needs no member id beyond the
      // signed-in caller already asserted above (loaded.userId).
      if (owner === 'me' && !loaded.userId) {
        return c.json(
          {
            error: 'A private connector link can only be minted for a signed-in member',
            code: 'CONNECTOR_AUTHORIZATION_REQUIRES_MEMBER',
          },
          409,
        );
      }
      // A suggested name for the NEW account ("Dad's Gmail"). The human sees it
      // prefilled in the dialog and may change it; the same rules as any label.
      let label: string | null = null;
      if (body.label !== undefined && body.label !== null) {
        const checked = validateConnectionLabel(body.label);
        if (!checked.ok) return c.json({ error: checked.error }, 400);
        label = checked.label;
      }

      const { token, expiresAt } = mintSetupLink(
        projectId,
        {
          kind: 'connector',
          slug,
          app: conn.app,
          uid: loaded.userId,
          sid: (c.get('sessionId') as string | undefined) ?? null,
          owner,
          label,
        },
        { expiresInMinutes: typeof body.expires_in_minutes === 'number' ? body.expires_in_minutes : undefined },
      );

      return c.json({
        kind: 'connector',
        url: `${frontendBase()}/connect/${token}`,
        slug,
        app: conn.app,
        owner,
        label,
        expires_at: new Date(expiresAt).toISOString(),
      });
    },
  );
}
