import { redirect } from 'next/navigation';

/**
 * /workspaces/[id]/artifacts: the library moved to `/apps`, where Apps and artifacts share one
 * gallery and one set of folders. An old link (with `?folder=`) lands on the same view there.
 */
export default async function ProjectArtifactsPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    for (const one of Array.isArray(value) ? value : value === undefined ? [] : [value]) query.append(key, one);
  }
  redirect(`/workspaces/${id}/apps${query.size ? `?${query}` : ''}`);
}
