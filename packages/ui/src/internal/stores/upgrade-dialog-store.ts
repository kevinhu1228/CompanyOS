import type { BillingState } from '@kortix/sdk';
import { create } from 'zustand';

export type UpgradeReason = 'subscription_required' | 'insufficient_credits' | 'no_account';

/**
 * The control or gate that opened the dialog. It goes into the web app's
 * `billing_modal_shown` and `billing_modal_clicked` events, so the funnel shows
 * which surface blocks people and which one converts. Our own names only.
 */
export type UpgradeTrigger =
  | 'send_gate'
  | 'session_blocked'
  | 'session_gate_card'
  | 'new_session'
  | 'new_session_refused'
  | 'api_402'
  | 'api_error'
  | 'no_model_toast'
  | 'model_gate'
  | 'voice_call'
  | 'dictation'
  | 'download'
  | 'sidebar_upgrade'
  | 'sidebar_balance'
  | 'free_pitch'
  | 'command_palette';

interface UpgradeDialogState {
  isOpen: boolean;
  reason: UpgradeReason;
  message: string;
  /** The account that actually needs the upgrade (the blocked account from the
   *  402 — e.g. the project's owning team account). `undefined` falls back to the
   *  user's primary account. The dialog scopes its billing state + subscribe
   *  action to this, so a non-billing member sees the *team's* gated CTA, not
   *  their own personal account's. */
  accountId?: string;
  /** From the 402 body — lets the modal show the top-up view (paid wallet
   *  drained) vs the plan picker (no plan) without guessing off tier_key. */
  hasSubscription?: boolean;
  /** The unambiguous state behind the block (lib/billing/billing-gate-state.ts).
   *  `reason` is the legacy 402 code and is lossy; this is what the modal picks
   *  its view and its copy from, so the gate that opened it and the modal can
   *  never say opposite things about the same account. */
  billingState?: BillingState;
  /** What opened the dialog; `undefined` for a caller that names none. */
  trigger?: UpgradeTrigger;
  /** The Credits tier the person last picked in the dialog. Reopening the
   *  dialog keeps it, so it opens on the entry tier only until they pick. */
  pickedMonthlyUsd?: number;
  setPickedMonthlyUsd: (monthlyUsd: number) => void;
  openUpgradeDialog: (opts: {
    reason?: UpgradeReason;
    message?: string;
    accountId?: string;
    hasSubscription?: boolean;
    billingState?: BillingState;
    trigger?: UpgradeTrigger;
  }) => void;
  closeUpgradeDialog: () => void;
}

export const useUpgradeDialogStore = create<UpgradeDialogState>((set) => ({
  isOpen: false,
  reason: 'subscription_required',
  message: '',
  accountId: undefined,
  hasSubscription: undefined,
  billingState: undefined,
  trigger: undefined,
  pickedMonthlyUsd: undefined,
  setPickedMonthlyUsd: (monthlyUsd) => set({ pickedMonthlyUsd: monthlyUsd }),
  openUpgradeDialog: (opts) =>
    set({
      isOpen: true,
      reason: opts.reason ?? 'subscription_required',
      message: opts.message ?? '',
      accountId: opts.accountId,
      hasSubscription: opts.hasSubscription,
      billingState: opts.billingState,
      trigger: opts.trigger,
    }),
  closeUpgradeDialog: () => set({ isOpen: false }),
}));
