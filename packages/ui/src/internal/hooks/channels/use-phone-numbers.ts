'use client';

import {
  addPhoneNumber,
  listPhoneNumbers,
  removePhoneNumber,
  searchAvailablePhoneNumbers,
  updatePhoneNumber,
  type AddPhoneNumberInput,
  type PhoneNumber,
  type PhoneNumbersResult,
  type SearchPhoneNumbersInput,
  type UpdatePhoneNumberInput,
} from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';

export type { AddPhoneNumberInput, PhoneNumber, UpdatePhoneNumberInput };

/**
 * The project's phone numbers. Each number is one ACCOUNT on the
 * `kortix_phone` connector profile, so the standard account surfaces
 * (default, who can use it) apply to it; these hooks add what only a phone
 * number has: buying it or routing one of your own Telnyx account, and how
 * it answers calls and who it may contact first.
 */
const numbersKey = (projectId: string | null) => ['channels', 'phone-numbers', projectId ?? 'none'] as const;

/** Everything that shows a number: the number list, the account list, the connector page. */
function refreshNumberViews(qc: QueryClient, projectId: string) {
  void qc.invalidateQueries({ queryKey: numbersKey(projectId) });
  void qc.invalidateQueries({ queryKey: ['connections', projectId] });
  void qc.invalidateQueries({ queryKey: qk.project.connectors(projectId) });
}

/** The numbers the viewer can use. Pass null to keep the query off (flag off). */
export function usePhoneNumbers(projectId: string | null) {
  return useQuery({
    queryKey: numbersKey(projectId),
    enabled: !!projectId,
    staleTime: 30_000,
    queryFn: async (): Promise<PhoneNumbersResult> =>
      projectId ? listPhoneNumbers(projectId) : { numbers: [], enabled: false, available: false },
  });
}

/** Numbers for sale on the server's carrier account; off until a search is asked. */
export function useAvailablePhoneNumbers(projectId: string, input: SearchPhoneNumbersInput | null) {
  return useQuery({
    queryKey: ['channels', 'phone-available', projectId, input],
    enabled: input !== null,
    staleTime: 60_000,
    queryFn: () => searchAvailablePhoneNumbers(projectId, input ?? {}),
  });
}

export function useAddPhoneNumber() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ projectId, ...input }: AddPhoneNumberInput & { projectId: string }) => addPhoneNumber(projectId, input),
    onSuccess: (_number, { projectId }) => refreshNumberViews(qc, projectId),
  });
}

export function useUpdatePhoneNumber() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ projectId, connectionId, ...patch }: UpdatePhoneNumberInput & { projectId: string; connectionId: string }) =>
      updatePhoneNumber(projectId, connectionId, patch),
    onSuccess: (_number, { projectId }) => refreshNumberViews(qc, projectId),
  });
}

export function useRemovePhoneNumber() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ projectId, connectionId }: { projectId: string; connectionId: string }) => removePhoneNumber(projectId, connectionId),
    onSuccess: (_result, { projectId }) => refreshNumberViews(qc, projectId),
  });
}
