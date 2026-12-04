'use client';

// The warning a model provider's setup shows while the workspace's EU data
// boundary is on. The boundary refuses no model or provider: where their data
// goes depends on the provider and how it is set up (its region, its
// endpoint). The text is the `models` part of the boundary status
// (`GET /accounts/:id/data-boundary`, apps/api/src/accounts/data-boundary.ts),
// translated by key with the API's English as the fallback.
//
// The read is quiet: a failure shows no toast and no notice, since the
// boundary refuses nothing here. A workspace id is accepted where the route
// takes an account id; the API maps it.

import { getAccountDataBoundary } from '@kortix/sdk';
import { useQuery } from '@tanstack/react-query';

import { WORKSPACE_DATA_BOUNDARY_QUERY } from '../../../access/iam/data-boundary-query';
import { Alert, AlertDescription, AlertTitle } from '../../../primitives/alert';
import { useTranslations } from '../../../i18n';

export { WORKSPACE_DATA_BOUNDARY_QUERY };
export const workspaceDataBoundaryQueryKey = (projectId: string) => [WORKSPACE_DATA_BOUNDARY_QUERY, projectId] as const;

export function DataBoundaryModelsNotice({ projectId, className }: { projectId: string; className?: string }) {
  const t = useTranslations('dataBoundary');
  const { data } = useQuery({
    queryKey: workspaceDataBoundaryQueryKey(projectId),
    queryFn: () => getAccountDataBoundary(projectId, { showErrors: false }),
    staleTime: 30_000,
    retry: false,
  });
  if (data?.boundary !== 'eu') return null;
  const models = data.parts.find((part) => part.id === 'models');
  const detail = t.has('parts.models.depends') ? t.raw('parts.models.depends') : models?.detail;
  return (
    <Alert variant="warning" className={className} data-testid="data-boundary-models-notice">
      <AlertTitle>{t.raw('modelsNoticeTitle')}</AlertTitle>
      {detail ? <AlertDescription>{detail}</AlertDescription> : null}
    </Alert>
  );
}
