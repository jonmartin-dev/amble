import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Each call to the worker, held open until the test lets it finish.
const calls: { path: string; sent: unknown; finish: (body?: unknown) => void }[] = [];
const onDrive = { on: true, target: { kind: 'household', fileId: 'f', name: 'Household', owner: null as string | null }, account: null, waiting: false, error: null, bridge: null };
let status: Record<string, unknown> = onDrive;
vi.mock('./api.ts', () => ({
  api: (path: string, init?: RequestInit) =>
    path === '/sync'
      ? Promise.resolve(status)
      : new Promise((resolve) => calls.push({ path, sent: init?.body && JSON.parse(String(init.body)), finish: (body = { merged: 0, uploaded: true, error: null }) => resolve(body) })),
  displayEmail: (email: string) => email,
}));
vi.mock('./google.ts', () => ({ googleConfigured: true, syncToken: async () => 'token', resumeAfterGoogle: () => null, canRenewQuietly: () => false }));
vi.mock('./native.ts', () => ({ native: false }));

describe('when a round of sync runs', () => {
  const on: Record<string, () => void> = {};
  const page = { visibilityState: 'visible', addEventListener: (type: string, fn: () => void) => (on[type] = fn), removeEventListener: () => {} };
  let stop: () => void;
  let sync: typeof import('./drive-sync.ts');
  /** Lets everything already settled run on. */
  const settle = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(async () => {
    vi.useFakeTimers();
    calls.length = 0;
    page.visibilityState = 'visible';
    status = onDrive;
    vi.stubGlobal('document', page);
    vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {} });
    vi.resetModules();
    sync = await import('./drive-sync.ts');
    stop = sync.startDriveSync(() => {});
    await settle();
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const leave = async () => {
    page.visibilityState = 'hidden';
    on.visibilitychange!();
    await settle();
  };

  it('sends a change made just before leaving, and nothing when there is none', async () => {
    calls[0]!.finish();
    await settle();
    await leave();
    expect(calls).toHaveLength(1);
    page.visibilityState = 'visible';
    sync.syncSoon();
    await leave();
    expect(calls).toHaveLength(2);
  });

  it('runs again after a round that began before the change', async () => {
    // The round from opening is still going when something's added and Amble is left.
    sync.syncSoon();
    await leave();
    expect(calls).toHaveLength(1);
    calls[0]!.finish();
    await settle();
    expect(calls).toHaveLength(2);
    calls[1]!.finish();
    await settle();
    // Just the once: that round had everything.
    await leave();
    expect(calls).toHaveLength(2);
  });

  it("takes the Drive file from someone who's out, on a server too while others are still on it", async () => {
    const kai = { name: 'Kai', email: 'kai@example.com' };
    const server = { kind: 'server', fileId: '', name: 'home.example', owner: null, url: 'https://home.example' };
    const bridge = { name: 'Household', owner: 'sam@example.com', account: 'sam@example.com', syncedAt: null, error: null };
    status = { ...onDrive, target: server, bridge };
    await sync.refreshStatus();
    const left = sync.takeFileFrom(kai);
    await settle();
    expect(calls.at(-1)).toMatchObject({ path: '/sync/unshare', sent: { token: 'token', email: 'kai@example.com' } });
    calls.at(-1)!.finish();
    expect(await left).toBeNull();
    // Someone else's file isn't this account's to take, so it says who can.
    status = { ...onDrive, target: server, bridge: { ...bridge, account: 'ali@example.com' } };
    await sync.refreshStatus();
    expect(await sync.takeFileFrom(kai)).toBe('They can open “Household” in Google Drive, and join again, until sam@example.com stops sharing it with them.');
    // With everyone moved, there's no file to take.
    status = { ...onDrive, target: server };
    await sync.refreshStatus();
    expect(await sync.takeFileFrom(kai)).toBeNull();
  });
});
