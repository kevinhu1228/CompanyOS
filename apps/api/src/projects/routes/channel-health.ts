import { createRoute, z } from '@hono/zod-openapi';
import { listChannelDeliveryHealthFor } from '../../channels/core/delivery-health';
import { auth, errors, json } from '../../openapi';
import { workspaceIdParam } from '../../shared/route-params';
import { loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';

const ChannelDeliveryHealthSchema = z.object({
  platform: z.string().openapi({ description: 'slack, teams, email, telegram, discord or phone.' }),
  workspace_id: z.string().openapi({ description: "The install's platform id: a Slack team, an email inbox id, a bot id, a phone number." }),
  failing_since: z.string().nullable().openapi({ description: 'Start of the open failure streak; null while delivery works.' }),
  failure_count: z.number().int().openapi({ description: 'Messages that failed in the open streak.' }),
  last_failure_at: z.string().nullable(),
  last_failure_code: z.string().nullable(),
  last_failure_message: z.string().nullable(),
  last_success_at: z.string().nullable(),
});

export function registerChannelHealthRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/channels/health',
      tags: ['channels'],
      summary: "Delivery health of the workspace's channels",
      description:
        "One entry per channel install that has received a message: the last success, the last failure and the open failure streak. A failing channel's messages start no session. A private email inbox is listed only to its owner.",
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: { 200: json(z.object({ channels: z.array(ChannelDeliveryHealthSchema) }), 'OK'), ...errors(404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c) ?? '';
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const channels = await listChannelDeliveryHealthFor(projectId, loaded.userId);
      return c.json({ channels }, 200);
    },
  );
}
