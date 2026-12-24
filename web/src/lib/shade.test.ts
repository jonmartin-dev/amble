import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { takeShadeActions, type ShadeAction } from './shade.ts';

const done = (taskId: string): ShadeAction => ({ op: 'done', taskId, at: Date.now() - 60_000 });
const paths = (send: ReturnType<typeof vi.fn>) => send.mock.calls.map(([path]) => path as string);

const refusal = (status: number) => Object.assign(new Error('no'), { status });
const stored = new Map<string, string>();

beforeEach(() => {
  stored.clear();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => stored.set(k, v),
    removeItem: (k: string) => stored.delete(k),
  });
});
afterAll(() => vi.unstubAllGlobals());

describe('taps in the shade', () => {
  it('go in once, with how long ago they were tapped', async () => {
    const send = vi.fn(async (_path: string, _init: RequestInit) => ({}));
    expect(await takeShadeActions([done('a')], send)).toBe(true);
    expect(paths(send)).toEqual(['/tasks/a/complete']);
    expect(Number((send.mock.calls[0]![1].headers as Record<string, string>)['Amble-Age'])).toBeGreaterThanOrEqual(60_000);
    expect(await takeShadeActions([], send)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("wait for next time when Amble couldn't take them, and stay in order", async () => {
    const down = vi.fn(async () => Promise.reject(refusal(0)));
    expect(await takeShadeActions([done('a'), { op: 'reopen', taskId: 'a' }], down)).toBe(false);
    // Nothing after it goes ahead of it.
    expect(down).toHaveBeenCalledTimes(1);
    const send = vi.fn(async (_path: string, init: RequestInit) => JSON.parse(init.body as string) as unknown);
    expect(await takeShadeActions([done('b')], send)).toBe(true);
    expect(paths(send)).toEqual(['/tasks/a/complete', '/tasks/a/complete', '/tasks/b/complete']);
    expect(send.mock.calls.map(([, init]) => init.body)).toEqual(['{"done":true}', '{"done":false}', '{"done":true}']);
  });

  it('let go of one that can never go in', async () => {
    const send = vi.fn(async (path: string, _init: RequestInit) => (path.includes('gone') ? Promise.reject(refusal(404)) : {}));
    expect(await takeShadeActions([done('gone'), done('b')], send)).toBe(true);
    expect(stored.size).toBe(0);
  });

  it('snooze the task when its reminder has gone', async () => {
    const fireAt = Date.now() + 3_600_000;
    const send = vi.fn(async (path: string, _init: RequestInit) => (path.startsWith('/reminders') ? Promise.reject(refusal(400)) : {}));
    await takeShadeActions([{ op: 'snooze', taskId: 'a', reminderId: 'r', fireAt }], send);
    expect(paths(send)).toEqual(['/reminders/r/snooze', '/tasks/a']);
    expect(send.mock.calls[1]![1].body).toBe(JSON.stringify({ remindAt: new Date(fireAt).toISOString() }));
  });
});
