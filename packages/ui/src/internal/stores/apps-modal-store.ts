'use client';

import { create } from 'zustand';

/** "Apps and extensions" dialog: any trigger (workspace menu, help menu, sidebar promo cards, `?apps=1`) opens the one mounted in the project sidebar. */
interface AppsModalState {
  open: boolean;
  setOpen: (open: boolean) => void;
}

export const useAppsModalStore = create<AppsModalState>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
}));
