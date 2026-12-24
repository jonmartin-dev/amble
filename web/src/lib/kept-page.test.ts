import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAGE_WAIT_MS, pageOrKept } from './kept-page.ts';

const page = (text: string, status = 200) => new Response(text, { status });
const kept = async () => page('kept');
const nothing = async () => undefined;
const text = async (res: Promise<Response>) => (await res).text();

describe('opening the page', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("takes the server's when it answers", async () => {
    expect(await text(pageOrKept(Promise.resolve(page('fresh')), kept))).toBe('fresh');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('opens the kept copy when the server never answers', async () => {
    const opened = text(pageOrKept(new Promise(() => {}), kept));
    await vi.advanceTimersByTimeAsync(PAGE_WAIT_MS);
    expect(await opened).toBe('kept');
  });

  it("opens the kept copy when the server can't be reached or its proxy says it's down", async () => {
    expect(await text(pageOrKept(Promise.reject(new TypeError('Failed to fetch')), kept))).toBe('kept');
    expect(await text(pageOrKept(Promise.resolve(page('Bad gateway', 502)), kept))).toBe('kept');
  });

  it('passes on a page the server refuses', async () => {
    expect((await pageOrKept(Promise.resolve(page('No', 403)), kept)).status).toBe(403);
  });

  it('waits for the server when there is no copy yet', async () => {
    let answer!: (res: Response) => void;
    const opened = text(pageOrKept(new Promise((resolve) => (answer = resolve)), nothing));
    await vi.advanceTimersByTimeAsync(PAGE_WAIT_MS * 5);
    answer(page('slow'));
    expect(await opened).toBe('slow');
    expect((await pageOrKept(Promise.resolve(page('Bad gateway', 502)), nothing)).status).toBe(502);
    await expect(pageOrKept(Promise.reject(new TypeError('Failed to fetch')), nothing)).rejects.toThrow('Failed to fetch');
  });
});
