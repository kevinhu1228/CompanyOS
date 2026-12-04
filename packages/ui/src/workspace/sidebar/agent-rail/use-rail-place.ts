'use client';

import { useWorkspaceSession } from '@kortix/sdk/react';
import { useCallback, useEffect } from 'react';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

import { sessionIdFromPath } from '../../../lib/routes';
import { useUiPathname } from '../../../providers/ui-provider';
import { resolvePlace, routePlace, type RailPlace } from './place';

interface RailPlaceState {
  /** The last agent per project: the home and the shared pages keep the panel on it. */
  lastAgent: Record<string, string>;
  /** A rail pick, held while the person stays on the page they picked it on. */
  chosen: { projectId: string; at: string; place: RailPlace } | null;
  setLast: (projectId: string, place: RailPlace) => void;
  choose: (projectId: string, at: string, place: RailPlace) => void;
}

const useRailPlaceStore = create<RailPlaceState>()(
  persist(
    (set) => ({
      lastAgent: {},
      chosen: null,
      setLast: (projectId, place) =>
        set((state) =>
          place.kind !== 'agent' || state.lastAgent[projectId] === place.name
            ? state
            : { lastAgent: { ...state.lastAgent, [projectId]: place.name } },
        ),
      choose: (projectId, at, place) => set({ chosen: { projectId, at, place } }),
    }),
    {
      // v2: v1 kept the last place, the project included.
      name: 'kortix.agent-rail-place.v2',
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({ lastAgent: state.lastAgent }),
    },
  ),
);

/**
 * The place the agent rail (`agent_rail`) shows, and `choose` for a rail
 * click: the picked place holds until the route moves on, then the route's
 * place (a session's is its agent) takes over. The last agent shown is kept,
 * so the home and the shared pages keep the panel on it.
 */
export function useRailPlace(projectId: string): { place: RailPlace; choose: (place: RailPlace) => void } {
  const pathname = useUiPathname() ?? '';
  const routed = routePlace(pathname, projectId);
  const sessionId = routed === 'session' ? sessionIdFromPath(pathname, projectId) : null;
  // The session row is already cached by the session page and the sidebar list.
  const { data: session } = useWorkspaceSession(projectId, sessionId ?? undefined, { enabled: !!sessionId });
  const lastAgent = useRailPlaceStore((s) => s.lastAgent[projectId]);
  const chosenEntry = useRailPlaceStore((s) => s.chosen);
  const chosen = chosenEntry && chosenEntry.projectId === projectId && chosenEntry.at === pathname ? chosenEntry.place : null;
  const place = resolvePlace({ routed, sessionAgent: session?.agent_name ?? null, chosen, lastAgent });

  const setLast = useRailPlaceStore((s) => s.setLast);
  useEffect(() => {
    setLast(projectId, place);
  }, [projectId, place, setLast]);

  const choosePlace = useRailPlaceStore((s) => s.choose);
  const choose = useCallback((next: RailPlace) => choosePlace(projectId, pathname, next), [choosePlace, projectId, pathname]);
  return { place, choose };
}
