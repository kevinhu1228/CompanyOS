'use client';

import { platformConfig, type ProjectTriggerListing } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { useQueryClient } from '@tanstack/react-query';

import { webhookUrlRoot } from './webhook-url';

/**
 * The API root a new webhook's address starts with: the server's own
 * (`webhook_base_url` on the trigger list), else a saved webhook's, else the
 * root of the API this browser talks to. Reads the cache only; it sends no request.
 */
export function useWebhookUrlRoot(projectId: string): string {
  const listing = useQueryClient().getQueryData<ProjectTriggerListing>(qk.project.triggers(projectId));
  const saved = (listing?.triggers ?? []).map((trigger) => trigger.webhook_url);
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  // The server says where its webhooks live; a saved webhook's address is the fallback for an older server.
  return webhookUrlRoot(saved, platformConfig().backendUrl || '/v1', origin, listing?.webhook_base_url ? `${listing.webhook_base_url}/` : null);
}
