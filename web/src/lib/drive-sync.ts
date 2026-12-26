// Keeping this device in step with Google Drive, or the household's own server, while Amble is
// open: a round when it opens, every minute while it's on screen, and soon after each change. The
// worker does the merging; for Drive this only brings it a Google token. When a browser's token runs out and can't be refreshed in place, it
// renews with a quick trip to Google at a moment nobody's using the page (google.ts), and asks for a
// tap only if that trip needed the person.
import { useSyncExternalStore } from 'react';
import { api, displayEmail } from './api.ts';
import { canRenewQuietly, forgetToken, googleConfigured, pickHouseholdFile, renewQuietly, resumeAfterGoogle, syncToken, tokenFromTap } from './google.ts';
import { native } from './native.ts';

export interface DriveSyncStatus {
  on: boolean;
  target: { kind: 'personal' | 'household' | 'server'; fileId: string; name: string; owner: string | null; url?: string } | null;
  account: { email: string; name: string | null } | null;
  syncedAt: string | null;
  error: string | null;
  waiting: boolean;
  /** The household's own server, when this device syncs through Drive and the household has one. */
  householdServer: string | null;
  /** The invite to it the household file carries, so moving there takes a tap. */
  householdJoin: string | null;
  /** Moved here from Drive: the Drive file this device keeps in step for whoever hasn't moved yet. */
  bridge: { name: string; owner: string | null; account: string | null; syncedAt: string | null; error: string | null } | null;
}

export interface DriveSyncState {
  status: DriveSyncStatus | null;
  syncing: boolean;
  /** Google wants the person: a tap brings sync back. */
  needsGoogle: boolean;
}

const EVERY_MS = 60_000;
const AFTER_CHANGE_MS = 4000;
// How long the page sits untouched before a renewal that reloads it is fine.
const IDLE_MS = 2 * 60_000;
const SIGN_IN_AGAIN = 'Google needs you to sign in again.';

let state: DriveSyncState = { status: null, syncing: false, needsGoogle: false };
const listeners = new Set<() => void>();
let onMerged: (() => void) | null = null;
let soon: ReturnType<typeof setTimeout> | undefined;
let running: Promise<void> | null = null;
// A change here that no round has picked up yet: made since the last one began.
let changed = false;
// The first round after Amble opens, when a reload costs nothing.
let opening = true;
let touchedAt = Date.now();

function set(patch: Partial<DriveSyncState>) {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export function useDriveSync() {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

/** What a Google account has from Amble: households (files it made, or picked before; Google shows Amble no others), and a copy of its own. */
const foundIn = (token: string) =>
  api<{ households: { id: string; mine: boolean }[]; personal: boolean }>('/sync/households', { method: 'POST', body: JSON.stringify({ token }) });

/** Joins the only household there is, or one picked in Google's picker. Null if they closed it. */
async function joinOne(token: string, households: { id: string }[], email?: string) {
  const fileId = households.length === 1 ? households[0]!.id : await pickHouseholdFile(token, email);
  if (!fileId) return null;
  return api<DriveSyncStatus>('/sync/connect', { method: 'POST', body: JSON.stringify({ token, mode: 'join', fileId }) });
}

/** Joins a household someone shared, which may not be the one this account has already. Null if they closed the picker. */
export async function joinHousehold(action: string, email?: string) {
  const token = await tokenFromTap(action, email);
  const { households } = await foundIn(token);
  return joinOne(token, households.filter((h) => !h.mine), email);
}

/** For a new device: brings in whatever this Google account has already. Null if they closed the picker. */
export async function bringIn(action: string) {
  const token = await tokenFromTap(action);
  const { households, personal } = await foundIn(token);
  if (households.length) return joinOne(token, households);
  if (!personal) throw new Error('This Google account has nothing from Amble yet. If someone shared their household with you, choose Join a household below.');
  return api<DriveSyncStatus>('/sync/connect', { method: 'POST', body: JSON.stringify({ token, mode: 'personal' }) });
}

/**
 * Once someone's out of the household: takes the household's Drive file away from them too (the one
 * it's moving from, on a server), so their devices can't go on using it. Returns what's left to do
 * by hand, if it couldn't.
 */
export async function takeFileFrom(person: { name: string; email: string }): Promise<string | null> {
  const { target, account, bridge } = state.status ?? {};
  const file = target?.kind === 'household' ? { ...target, account: account?.email } : target?.kind === 'server' ? bridge : null;
  if (!file || !displayEmail(person.email) || person.email === file.owner) return null;
  const mine = file.owner != null && file.owner === file.account;
  try {
    const token = mine ? await syncToken(false, file.account!) : null;
    if (token) {
      await api('/sync/unshare', { method: 'POST', body: JSON.stringify({ token, email: person.email }) });
      return null;
    }
  } catch {
    // Said below.
  }
  return `They can open “${file.name}” in Google Drive, and join again, until ${mine ? 'you stop' : `${file.owner ?? 'whoever made it'} stops`} sharing it with them.`;
}

export const driveSyncState = () => state;

export async function refreshStatus() {
  const status = await api<DriveSyncStatus>('/sync');
  set({ status });
  return status;
}

/**
 * Whether reloading the page now would cost nobody anything: Amble just opened, the tab is hidden
 * with changes to send, or the page has sat untouched with nothing open or being typed in.
 */
function quietMoment(status: DriveSyncStatus) {
  if (opening) return true;
  if (document.visibilityState === 'hidden') return status.waiting || changed;
  if (Date.now() - touchedAt < IDLE_MS) return false;
  const typing = document.activeElement?.matches('input, textarea, select, [contenteditable="true"]');
  return !typing && !document.querySelector('[role="dialog"], dialog[open]');
}

/** One round, if sync is on and there's a token. With `tap`, it may open Google's sign-in. */
export function syncNow({ tap = false } = {}): Promise<void> {
  // The one going on may have left with what was here before the latest change, so that gets another.
  if (running) return changed ? running.then(() => syncNow({ tap })) : running;
  running = (async () => {
    try {
      const status = state.status ?? (await refreshStatus());
      if (!status.on) return;
      // A server needs no Google token: the device keeps its own sign-in there. One that moved from
      // Drive brings the Drive file along for the others while a token comes without asking.
      if (status.target?.kind === 'server') {
        set({ syncing: true, needsGoogle: false });
        changed = false;
        const token = status.bridge ? await syncToken(false, status.bridge.account ?? undefined).catch(() => null) : null;
        const result = await api<{ merged: number }>('/sync/run', { method: 'POST', body: JSON.stringify(token ? { token } : {}) });
        if (result.merged > 0) onMerged?.();
        await refreshStatus();
        return;
      }
      // The Android app can get a fresh token itself when Google turns one down, so it tries twice.
      for (let attempt = 0; attempt < (native ? 2 : 1); attempt++) {
        const token = await syncToken(tap, status.account?.email);
        if (!token) {
          const email = status.account?.email;
          const quietly = !native && Boolean(email) && canRenewQuietly();
          if (quietly && quietMoment(status)) await renewQuietly(email!);
          // Otherwise it waits for a quieter moment, or, if Google wants the person, for a tap.
          set({ needsGoogle: !quietly });
          return;
        }
        set({ syncing: true, needsGoogle: false });
        changed = false;
        const result = await api<{ merged: number; uploaded: boolean; error: string | null }>('/sync/run', { method: 'POST', body: JSON.stringify({ token }) });
        if (result.merged > 0) onMerged?.();
        if (result.error !== SIGN_IN_AGAIN) break;
        forgetToken();
        set({ needsGoogle: !native || attempt > 0 });
      }
      await refreshStatus();
    } finally {
      opening = false;
      set({ syncing: false });
      running = null;
    }
  })();
  return running;
}

/** After a change here, a round a few seconds later picks it up (several changes share one round). */
export function syncSoon() {
  if (!state.status?.on) return;
  changed = true;
  clearTimeout(soon);
  soon = setTimeout(() => void syncNow().catch(() => {}), AFTER_CHANGE_MS);
}

/** Starts syncing for as long as the app is open. `merged` refreshes the screen after others' changes. */
export function startDriveSync(merged: () => void) {
  onMerged = merged;
  // Back from Google after a tap on "Continue": the token is in hand now.
  if (googleConfigured) resumeAfterGoogle('sync');
  void refreshStatus()
    .then((s) => {
      if (s.on) return syncNow();
      opening = false;
    })
    .catch(() => {});
  const timer = setInterval(() => {
    if (document.visibilityState === 'visible') void syncNow().catch(() => {});
  }, EVERY_MS);
  // Coming back gets a round; leaving only syncs when local changes are actually waiting to go out,
  // the one made a moment ago included.
  const onVisible = () => {
    if (document.visibilityState === 'visible' || changed || state.status?.waiting) void syncNow().catch(() => {});
  };
  const touched = () => (touchedAt = Date.now());
  document.addEventListener('visibilitychange', onVisible);
  for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart']) window.addEventListener(type, touched, { passive: true, capture: true });
  return () => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisible);
    for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart']) window.removeEventListener(type, touched, { capture: true });
  };
}
