'use client';

import { useMemo } from 'react';
import type { Agent } from '../core/runtime/runtime-types';
import { useRuntimeAgents } from './use-runtime-sessions';
import { isSelectableAgent } from '../core/rest/projects-client/project-agents';

/**
 * The agents a user can pick, filtered by `isSelectableAgent`.
 *
 * Pass `projectId`. It reads the Kortix project config, which lists only the
 * project's own agents and works before any sandbox exists. Without it the
 * hook reads the sandbox runtime's agent list, which also contains the
 * runtime's built-in agents (`build`, `plan`, …) that are not project agents.
 */
export function useVisibleAgents(options?: {
  directory?: string;
  projectId?: string | null;
}): Agent[] {
  const { data: agents = [] } = useRuntimeAgents(options);
  return useMemo(
    () => agents.filter(isSelectableAgent),
    [agents]
  );
}

/**
 * The same list as `useVisibleAgents`: `mode` no longer hides an agent.
 * Kept for callers.
 */
export function useAllVisibleAgents(options?: {
  directory?: string;
  projectId?: string | null;
}): Agent[] {
  const { data: agents = [] } = useRuntimeAgents(options);
  return useMemo(
    () => agents.filter(isSelectableAgent),
    [agents]
  );
}
