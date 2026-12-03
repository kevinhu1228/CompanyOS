/**
 * A webhook's web address before it exists. The API builds it as
 * `<api root>/v1/webhooks/workspaces/<workspace id>/<slug>`
 * (`buildPublicWebhookUrl`, `apps/api/src/projects/lib/trigger-draft.ts`),
 * so the composer can show it while the person still types the name.
 *
 * The API root is the server's public URL (`KORTIX_URL`), which the browser
 * does not know. A saved webhook of the workspace carries it in its
 * `webhook_url`, so that wins; without one, the root of the API the browser
 * talks to stands in (the same host wherever the API is not tunnelled).
 */

const WEBHOOK_PATH = /^(.*)\/v1\/webhooks\/(?:workspaces|projects)\//;

/** The API root without `/v1` or `/v1/router`, from the browser's backend URL (absolute or root-relative). */
export function apiRootFromBackendUrl(backendUrl: string, origin: string): string {
  let url = backendUrl.trim();
  while (url.endsWith('/')) url = url.slice(0, -1);
  if (!/^https?:\/\//i.test(url)) url = `${origin}${url.startsWith('/') ? '' : '/'}${url}`;
  return url.replace(/\/v1\/router$/, '').replace(/\/v1$/, '');
}

/**
 * The API root a new webhook's address starts with: the server's own
 * (`webhook_base_url`), else a saved webhook's, else the browser's API root.
 */
export function webhookUrlRoot(
  savedUrls: readonly (string | null | undefined)[],
  backendUrl: string,
  origin: string,
  serverBase?: string | null,
): string {
  for (const url of [serverBase, ...savedUrls]) {
    const match = url?.match(WEBHOOK_PATH);
    if (match?.[1]) return match[1];
  }
  return apiRootFromBackendUrl(backendUrl, origin);
}

/** The address the API gives a webhook trigger with this slug. */
export function webhookUrlFor(root: string, workspaceId: string, slug: string): string {
  return `${root}/v1/webhooks/workspaces/${workspaceId}/${slug}`;
}
