import { describe, expect, it, vi } from 'vitest';
import { createAi } from '../ai/client.ts';
import { openDatabase } from '../db/index.ts';
import { serverSettings } from '../db/schema.ts';
import type { FileStore } from '../domain/files.ts';
import { createLocalApp, deviceAdopt, deviceConfig, deviceMember } from '../local.ts';
import { createLocalPush } from '../notify/local-push.ts';
import { startCapture } from './capture.ts';
import { createFakeDrive, type FakeDrive } from './fake-drive.ts';
import { createSyncService } from './service.ts';
import { pruneHistory } from './state.ts';

const SCHEMA = '0010_sync';
const ORIGIN = 'https://amble.example';

const noFiles: FileStore = {
  save: async () => ({ sha256: '0'.repeat(64), size: 1 }),
  get: async () => null,
  sweep: async () => 0,
};

/** A phone or laptop running Amble with no server, syncing through the fake Drive. */
function device(drive: FakeDrive, token: string, db = openDatabase(':memory:')) {
  const config = deviceConfig(ORIGIN, '', 'America/Chicago');
  const sync = createSyncService({ db, schema: SCHEMA, fetchImpl: drive.fetch, adopt: deviceAdopt(db, config), person: () => deviceMember(db)?.id ?? null });
  const app = createLocalApp({
    db,
    config,
    ai: createAi(config, db, fetch, { seal: (k) => k, open: (k) => k }),
    push: createLocalPush(db, async () => true),
    files: noFiles,
    sync,
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`${ORIGIN}/api${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: res.status === 204 ? null : await res.json() };
  };
  return {
    db,
    sync,
    call,
    connect: (how: Record<string, unknown>) => call('POST', '/sync/connect', { token, ...how }),
    run: () => call('POST', '/sync/run', { token }),
    titles: async () => ((await call('GET', '/tasks')).json.tasks as { title: string }[]).map((t) => t.title).sort(),
    me: async () => (await call('GET', '/session')).json.member,
  };
}

describe('sync through Google Drive', () => {
  it("backs one person's data up to their Drive and brings it to their next device", async () => {
    const drive = createFakeDrive();
    const sam = drive.user('sam@example.com', 'Sam Lee');
    const phone = device(drive, sam);
    await phone.call('POST', '/device/start', { name: 'Sam' });
    await phone.call('POST', '/tasks', { title: 'Renew the car tags' });
    const connected = await phone.connect({ mode: 'personal' });
    expect(connected.json).toMatchObject({ on: true, target: { kind: 'personal' }, account: { email: 'sam@example.com' }, waiting: false });
    expect(drive.files()).toEqual([expect.objectContaining({ name: 'almanac.state', owner: 'sam@example.com', appData: true })]);
    // The phone's member now has Sam's real address.
    expect((await phone.me()).email).toBe('sam@example.com');

    // A new laptop, never set up, starts from what's in Drive and is Sam straight away.
    const laptop = device(drive, sam);
    expect((await laptop.me())).toBeNull();
    expect((await laptop.connect({ mode: 'personal' })).status).toBe(200);
    expect((await laptop.me()).id).toBe((await phone.me()).id);
    expect(await laptop.titles()).toEqual(['Renew the car tags']);
    // One set of starter groups, not two.
    expect((await laptop.call('GET', '/groups')).json.groups).toHaveLength(6);

    await laptop.call('POST', '/tasks', { title: 'Book the dentist' });
    expect((await laptop.call('GET', '/sync')).json.waiting).toBe(true);
    expect((await laptop.run()).json).toMatchObject({ uploaded: true, error: null });
    expect((await phone.run()).json).toMatchObject({ merged: expect.any(Number), error: null });
    expect(await phone.titles()).toEqual(['Book the dentist', 'Renew the car tags']);
  });

  it('shares a household file, and someone who picks it joins with what they had', async () => {
    const drive = createFakeDrive();
    const sam = drive.user('sam@example.com', 'Sam Lee');
    const ali = drive.user('ali@example.com', 'Ali Kim');
    const samPhone = device(drive, sam);
    await samPhone.call('POST', '/device/start', { name: 'Sam' });
    await samPhone.call('POST', '/tasks', { title: 'Fix the gate' });
    const made = await samPhone.connect({ mode: 'create', name: 'Lee-Kim household' });
    expect(made.json.target).toMatchObject({ kind: 'household', name: 'Lee-Kim household', owner: 'sam@example.com' });
    const fileId = made.json.target.fileId;

    expect((await samPhone.call('POST', '/sync/share', { token: sam, email: 'Ali@Example.com', name: 'Ali' })).status).toBe(200);
    expect(drive.sent).toEqual([expect.objectContaining({ to: 'ali@example.com', fileId })]);
    // Ali is in the household already, so tasks can go to them.
    const people = (await samPhone.call('GET', '/members')).json.members.map((m: { email: string }) => m.email).sort();
    expect(people).toEqual(['ali@example.com', 'sam@example.com']);
    await samPhone.run();

    // Ali has been using Amble alone, with a task in their own Home group.
    const aliPhone = device(drive, ali);
    await aliPhone.call('POST', '/device/start', { name: 'Ali' });
    const home = (await aliPhone.call('GET', '/groups')).json.groups.find((g: { name: string }) => g.name === 'Home');
    await aliPhone.call('POST', '/tasks', { title: 'Water the tomatoes', groupId: home.id });

    // Without picking the file in Google's picker, Amble can't open it.
    expect((await aliPhone.connect({ mode: 'join', fileId })).json.error).toMatch(/isn't an Amble household file/);
    drive.pick('ali@example.com', fileId);
    expect((await aliPhone.connect({ mode: 'join', fileId })).status).toBe(200);

    const aliMember = await aliPhone.me();
    const samsAli = (await samPhone.call('GET', '/members')).json.members.find((m: { email: string }) => m.email === 'ali@example.com');
    expect(aliMember.id).toBe(samsAli.id);
    // Ali's Home folded into the household's Home, task and all.
    const groupsNow = (await aliPhone.call('GET', '/groups')).json.groups.map((g: { name: string }) => g.name);
    expect(groupsNow.filter((n: string) => n === 'Home')).toHaveLength(1);
    expect(await aliPhone.titles()).toEqual(['Fix the gate', 'Water the tomatoes']);

    await samPhone.run();
    const tomatoes = (await samPhone.call('GET', '/tasks?q=tomatoes')).json.tasks[0];
    expect(tomatoes).toMatchObject({ groupName: 'Home', createdById: aliMember.id, createdByName: 'Ali' });
  });

  it('tells devices on the household file when the household has its own server', async () => {
    const drive = createFakeDrive();
    const sam = drive.user('sam@example.com', 'Sam Lee');
    const phone = device(drive, sam);
    await phone.call('POST', '/device/start', { name: 'Sam' });
    const fileId = (await phone.connect({ mode: 'create', name: 'Lee household' })).json.target.fileId;
    expect((await phone.call('GET', '/sync')).json.householdServer).toBeNull();

    // Sam's server joins the file, and notes itself on it.
    const server = createSyncService({ db: openDatabase(':memory:'), schema: SCHEMA, fetchImpl: drive.fetch, hub: true, serverUrl: 'https://home.example' });
    await server.connect(sam, { mode: 'join', fileId });
    expect(server.status().householdServer).toBeNull();
    await phone.run();
    expect((await phone.call('GET', '/sync')).json.householdServer).toBe('https://home.example');
  });

  it("sends a change again when another device wrote over the file without it", async () => {
    const drive = createFakeDrive();
    const sam = drive.user('sam@example.com', 'Sam');
    const a = device(drive, sam);
    await a.call('POST', '/device/start', { name: 'Sam' });
    await a.connect({ mode: 'personal' });
    const b = device(drive, sam);
    await b.connect({ mode: 'personal' });

    // Both change things; A writes first, then B writes a copy that hasn't seen A's change.
    await a.call('POST', '/tasks', { title: 'From A' });
    await b.call('POST', '/tasks', { title: 'From B' });
    const bStateBefore = b.sync.status();
    expect(bStateBefore.waiting).toBe(true);
    await a.run();
    // B's round sees the new file, merges A's change, and writes both.
    await b.run();
    await a.run();
    expect(await a.titles()).toEqual(['From A', 'From B']);
    expect(await b.titles()).toEqual(['From A', 'From B']);
    expect((await a.call('GET', '/sync')).json.waiting).toBe(false);
    expect((await b.call('GET', '/sync')).json.waiting).toBe(false);
  });

  it('puts back what another device wrote over, for one that may not be opened again', async () => {
    const drive = createFakeDrive();
    const sam = drive.user('sam@example.com', 'Sam');
    const [a, b, c] = [device(drive, sam), device(drive, sam), device(drive, sam)];
    await a.call('POST', '/device/start', { name: 'Sam' });
    for (const d of [a, b, c]) await d.connect({ mode: 'personal' });
    const { fileId } = (await a.call('GET', '/sync')).json.target;
    const before = drive.bytes(fileId);
    await c.call('POST', '/tasks', { title: 'From the lost phone' });
    await c.run();
    await b.run();
    // Another device wrote the file at the same moment, without it. C is never opened again.
    await drive.write(fileId, before);
    await b.run();
    await a.run();
    for (const d of [a, b]) expect(await d.titles()).toEqual(['From the lost phone']);
    // Then it's quiet: nobody writes the file again.
    for (const d of [a, b]) expect((await d.run()).json).toEqual({ merged: 0, uploaded: false, error: null });
  });

  it('settles on one hidden copy when two devices start at the same moment', async () => {
    const drive = createFakeDrive();
    const sam = drive.user('sam@example.com', 'Sam');
    const phone = device(drive, sam);
    await phone.call('POST', '/device/start', { name: 'Sam' });
    await phone.call('POST', '/tasks', { title: 'From the phone' });
    const laptop = device(drive, sam);
    await laptop.call('POST', '/device/start', { name: 'Sam' });
    await laptop.call('POST', '/tasks', { title: 'From the laptop' });
    await Promise.all([phone.connect({ mode: 'personal' }), laptop.connect({ mode: 'personal' })]);
    expect(drive.files()).toHaveLength(2);
    for (let i = 0; i < 2; i++) for (const d of [phone, laptop]) expect((await d.run()).json.error).toBeNull();

    expect(drive.files().map((f) => f.name).sort()).toEqual(['almanac.state', 'almanac.state.folded']);
    const on = async (d: { call: typeof phone.call }) => (await d.call('GET', '/sync')).json.target.fileId;
    expect(await on(phone)).toBe(await on(laptop));
    for (const d of [phone, laptop]) {
      expect(await d.titles()).toEqual(['From the laptop', 'From the phone']);
      expect((await d.call('GET', '/members')).json.members).toHaveLength(1);
      expect((await d.call('GET', '/groups')).json.groups).toHaveLength(6);
      expect(await d.me()).toMatchObject({ email: 'sam@example.com' });
    }
    // The next one finds just the one.
    const tablet = device(drive, sam);
    await tablet.connect({ mode: 'personal' });
    expect(await on(tablet)).toBe(await on(phone));
  });

  it('says what came in from another hidden copy it settled on, so the app shows it', async () => {
    const drive = createFakeDrive();
    const sam = drive.user('sam@example.com', 'Sam');
    const phone = device(drive, sam);
    await phone.call('POST', '/device/start', { name: 'Sam' });
    await phone.call('POST', '/tasks', { title: 'From the phone' });
    await phone.connect({ mode: 'personal' });
    // The laptop looked a moment too soon to see the phone's.
    const early: typeof fetch = async (input, init) => (String(input).includes('files?') && !init?.method ? Response.json({ files: [] }) : drive.fetch(input, init));
    const laptop = device({ ...drive, fetch: early }, sam);
    await laptop.call('POST', '/device/start', { name: 'Sam' });
    await laptop.connect({ mode: 'personal' });
    expect(drive.files()).toHaveLength(2);
    expect(await laptop.titles()).toEqual([]);
    const again = device(drive, sam, laptop.db);
    const { merged, error } = (await again.run()).json;
    expect(error).toBeNull();
    expect(await again.titles()).toEqual(['From the phone']);
    expect(merged).toBeGreaterThan(0);
  });

  it.each(['phone', 'laptop'])("leaves whoever's on two devices that started at once an admin, when their row comes from the %s", async (from) => {
    const drive = createFakeDrive();
    const sam = drive.user('sam@example.com', 'Sam');
    const [phone, laptop] = [device(drive, sam), device(drive, sam)];
    // The row with the lower id is the one that stays.
    const [low, high] = ['00000000-0000-4000-8000-000000000000', 'ffffffff-ffff-4fff-bfff-ffffffffffff'] as const;
    const ids = from === 'phone' ? ([low, high] as const) : ([high, low] as const);
    const newId = vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce(ids[0]);
    await phone.call('POST', '/device/start', { name: 'Sam' });
    newId.mockReturnValueOnce(ids[1]);
    await laptop.call('POST', '/device/start', { name: 'Sam' });
    newId.mockRestore();
    expect([(await phone.me()).id, (await laptop.me()).id]).toEqual(ids);

    await Promise.all([phone.connect({ mode: 'personal' }), laptop.connect({ mode: 'personal' })]);
    for (let i = 0; i < 2; i++) for (const d of [phone, laptop]) await d.run();
    for (const d of [phone, laptop]) expect(await d.me()).toMatchObject({ id: low, email: 'sam@example.com', role: 'admin' });
  });

  /** Runs something on a device whose date is off by some days, `later` days from now. */
  const dated = async (drive: FakeDrive, off: number, work: () => Promise<unknown>, later = 0) => {
    const right = Date.now;
    drive.clock.now = () => right() + later * 86_400_000;
    Date.now = () => right() + (later + off) * 86_400_000;
    try {
      await work();
    } finally {
      Date.now = right;
      drive.clock.now = () => Date.now();
    }
  };
  /** One person's phone and tablet, with a task on both. */
  async function pair() {
    const drive = createFakeDrive();
    const sam = drive.user('sam@example.com', 'Sam');
    const phone = device(drive, sam);
    await phone.call('POST', '/device/start', { name: 'Sam' });
    const { task } = (await phone.call('POST', '/tasks', { title: 'Vet' })).json as { task: { id: string } };
    await phone.connect({ mode: 'personal' });
    const tablet = device(drive, sam);
    await tablet.connect({ mode: 'personal' });
    await phone.run();
    const { fileId } = (await phone.call('GET', '/sync')).json.target as { fileId: string };
    const rename = (d: typeof phone, title: string) => d.call('PATCH', `/tasks/${task.id}`, { title });
    return { drive, sam, phone, tablet, rename, file: () => drive.bytes(fileId) };
  }
  const WRONG = "This device's date is wrong, so it can't sync. Set the right date and it carries on by itself.";

  it('waits while its date is days ahead, holding nobody else up, and its changes keep their right order', async () => {
    const { drive, phone, tablet, rename, file } = await pair();
    const before = file();
    await dated(drive, 5, async () => {
      await rename(tablet, 'Vet Thursday');
      await tablet.call('POST', '/tasks', { title: 'Bins out' });
      expect((await tablet.run()).json).toMatchObject({ error: WRONG, uploaded: false });
    });
    expect(file()).toBe(before);
    // Half a day later the phone changes the same task, after the tablet did.
    await dated(drive, 0, async () => {
      await rename(phone, 'Vet moved to Friday');
      expect((await phone.run()).json).toMatchObject({ error: null, uploaded: true });
    }, 0.5);
    // The tablet's date is put right the day after.
    await dated(drive, 0, async () => {
      expect((await tablet.run()).json.error).toBeNull();
      await phone.run();
      for (const d of [phone, tablet]) expect(await d.titles()).toEqual(['Bins out', 'Vet moved to Friday']);
      // And then it's quiet.
      for (const d of [phone, tablet, phone]) expect((await d.run()).json).toEqual({ merged: 0, uploaded: false, error: null });
    }, 1);
  });

  it('waits while its date is days behind, losing nothing changed meanwhile, there or here', async () => {
    const { drive, sam, phone, tablet, rename, file } = await pair();
    await rename(phone, 'Vet Thursday');
    await phone.run();
    const before = file();
    await dated(drive, -3, async () => {
      await tablet.call('POST', '/tasks', { title: 'Bins out' });
      expect((await tablet.run()).json).toMatchObject({ error: WRONG, uploaded: false });
      expect((await tablet.call('GET', '/sync')).json).toMatchObject({ on: true, waiting: true, error: WRONG });
      // Joining somewhere waits too.
      expect((await device(drive, sam).connect({ mode: 'personal' })).json.error).toBe(WRONG);
    });
    expect(file()).toBe(before);
    expect((await tablet.run()).json.error).toBeNull();
    await phone.run();
    for (const d of [phone, tablet]) expect(await d.titles()).toEqual(['Bins out', 'Vet Thursday']);
  });

  it('keeps an edit made while its date was behind and nothing was looking', async () => {
    const { drive, phone, tablet, rename } = await pair();
    await rename(phone, 'Vet Thursday');
    await dated(drive, -5, () => rename(phone, 'Vet Friday'));
    await phone.run();
    await tablet.run();
    for (const d of [phone, tablet]) expect(await d.titles()).toEqual(['Vet Friday']);
  });

  it('keeps what was changed after Amble was opened with its date days behind', async () => {
    const { drive, sam, phone, tablet, rename } = await pair();
    const { task: bins } = (await phone.call('POST', '/tasks', { title: 'Bins out' })).json as { task: { id: string } };
    await phone.run();
    await tablet.run();
    let again = tablet;
    await dated(drive, -3, async () => {
      again = device(drive, sam, tablet.db);
      await rename(again, 'Vet Friday');
      expect((await again.call('POST', `/tasks/${bins.id}/archive`, {})).status).toBe(200);
      await again.call('POST', '/tasks', { title: 'Call mom' });
      expect((await again.call('GET', '/sync')).json.waiting).toBe(true);
    });
    await again.run();
    await phone.run();
    await rename(phone, 'Vet on Friday');
    await phone.run();
    await again.run();
    for (const d of [phone, again]) expect(await d.titles()).toEqual(['Call mom', 'Vet on Friday']);
  });

  it("says what came in even when it can't send its own", async () => {
    const { drive, sam, phone, tablet } = await pair();
    await phone.call('POST', '/tasks', { title: 'Call mom' });
    await phone.run();
    await tablet.call('POST', '/tasks', { title: 'Bins out' });
    const offline = device({ ...drive, fetch: (input, init) => (init?.method === 'PATCH' ? Promise.reject(new TypeError('fetch failed')) : drive.fetch(input, init)) }, sam, tablet.db);
    const { merged, error } = (await offline.run()).json;
    expect(error).toBe("Couldn't reach Google Drive.");
    expect(merged).toBeGreaterThan(0);
    expect(await offline.titles()).toEqual(['Bins out', 'Call mom', 'Vet']);
  });

  it('takes a change made once the date is right again as the later one', async () => {
    const { drive, sam, phone, tablet, rename } = await pair();
    for (const reopened of [false, true]) {
      await dated(drive, 5, () => rename(tablet, 'Vet Thursday'));
      await dated(drive, 0, async () => {
        await rename(phone, 'Vet Friday');
        expect((await phone.run()).json.error).toBeNull();
      }, 1);
      await dated(drive, 0, async () => {
        const again = reopened ? device(drive, sam, tablet.db) : tablet;
        await rename(again, 'No vet after all');
        await again.run();
        await phone.run();
        for (const d of [phone, again]) expect(await d.titles(), `reopened: ${reopened}`).toEqual(['No vet after all']);
      }, 1.1);
    }
  });

  it("keeps what changed after a copy was made that this device never heard about", async () => {
    const drive = createFakeDrive();
    const sam = drive.user('sam@example.com', 'Sam');
    let lost = true;
    const cut: typeof fetch = async (input, init) => {
      const res = await drive.fetch(input, init);
      if (lost && init?.method === 'POST') throw new TypeError('fetch failed');
      return res;
    };
    const phone = device({ ...drive, fetch: cut }, sam);
    await phone.call('POST', '/device/start', { name: 'Sam' });
    // It has times of its own from syncing somewhere before.
    startCapture(phone.db);
    phone.db.insert(serverSettings).values({ key: 'sync', value: { site: 'aaaaaaaa', target: null, account: null, md5: null, sites: {}, syncedAt: null, error: null, left: 'https://home.example' } }).run();
    const again = device({ ...drive, fetch: cut }, sam, phone.db);
    const { task } = (await again.call('POST', '/tasks', { title: 'Vet Thursday' })).json as { task: { id: string } };
    expect((await again.connect({ mode: 'personal' })).json.error).toBe("Couldn't reach Google Drive.");
    expect(drive.files()).toHaveLength(1);
    await again.call('PATCH', `/tasks/${task.id}`, { title: 'Vet Friday' });
    lost = false;
    expect((await again.connect({ mode: 'personal' })).json).toMatchObject({ on: true, error: null });
    const tablet = device(drive, sam);
    await tablet.connect({ mode: 'personal' });
    for (const d of [again, tablet]) expect(await d.titles()).toEqual(['Vet Friday']);
  });

  it('starts nothing over when a household file could not be made', async () => {
    const { drive, sam, phone, tablet, rename } = await pair();
    // Stopped, with a change made since.
    await phone.call('DELETE', '/sync');
    await rename(phone, 'Vet Thursday');
    const answer = drive.fetch;
    let down = true;
    const flaky = device({ ...drive, fetch: (input, init) => (down && init?.method === 'POST' ? Promise.reject(new TypeError('fetch failed')) : answer(input, init)) }, sam, phone.db);
    expect((await flaky.connect({ mode: 'create', name: 'Household' })).json.error).toBe("Couldn't reach Google Drive.");
    expect((await flaky.call('GET', '/sync')).json.on).toBe(false);
    down = false;
    await flaky.connect({ mode: 'personal' });
    await tablet.run();
    for (const d of [flaky, tablet]) expect(await d.titles()).toEqual(['Vet Thursday']);
  });

  it("brings nothing back from a device that wasn't opened for longer than removals are kept", async () => {
    const drive = createFakeDrive();
    const samToken = drive.user('sam@example.com', 'Sam');
    const sam = device(drive, samToken);
    await sam.call('POST', '/device/start', { name: 'Sam' });
    await sam.connect({ mode: 'personal' });
    const list = ((await sam.call('GET', '/groups')).json.groups as { id: string; kind: string }[]).find((g) => g.kind === 'list')!;
    await sam.call('POST', `/lists/${list.id}/items`, { name: 'Milk' });
    await sam.call('POST', '/members', { name: 'Kai', email: 'kai@example.com' });
    await sam.run();
    const old = device(drive, samToken);
    await old.connect({ mode: 'personal' });
    // And one that was stopped, then started again.
    const stopped = device(drive, samToken);
    await stopped.connect({ mode: 'personal' });
    await stopped.call('DELETE', '/sync');
    const kai = ((await sam.call('GET', '/members')).json.members as { id: string; name: string }[]).find((m) => m.name === 'Kai')!;
    await sam.call('DELETE', `/members/${kai.id}`);
    sam.db.$client.prepare(`DELETE FROM list_items`).run();
    await sam.run();
    const right = Date.now;
    try {
      Date.now = () => right() + 200 * 86_400_000;
      pruneHistory(sam.db);
      await sam.call('POST', '/tasks', { title: 'Months later' });
      await sam.run();
      await old.call('POST', '/tasks', { title: 'Opened again' });
      expect((await old.run()).json.error).toBeNull();
      expect((await stopped.connect({ mode: 'personal' })).json).toMatchObject({ on: true, error: null });
      await sam.run();
      for (const d of [sam, old, stopped]) {
        expect(((await d.call('GET', '/members')).json.members as { name: string }[]).map((m) => m.name)).toEqual(['Sam']);
        expect((await d.call('GET', `/lists/${list.id}`)).json.open).toEqual([]);
        expect(await d.titles()).toEqual(['Months later', 'Opened again']);
      }
    } finally {
      Date.now = right;
    }
  });

  it('picks up a new name someone gave the file in Drive', async () => {
    const drive = createFakeDrive();
    const sam = drive.user('sam@example.com', 'Sam');
    const a = device(drive, sam);
    await a.call('POST', '/device/start', { name: 'Sam' });
    await a.connect({ mode: 'personal' });
    const [file] = drive.files();
    drive.rename(file!.id, 'Our place');
    await a.run();
    expect((await a.call('GET', '/sync')).json.target).toMatchObject({ name: 'Our place' });
  });

  it('keeps what changed while sync was stopped when it starts again', async () => {
    const drive = createFakeDrive();
    const sam = drive.user('sam@example.com', 'Sam');
    const phone = device(drive, sam);
    await phone.call('POST', '/device/start', { name: 'Sam' });
    const { task } = (await phone.call('POST', '/tasks', { title: 'Renew passport' })).json;
    await phone.connect({ mode: 'personal' });
    const laptop = device(drive, sam);
    await laptop.connect({ mode: 'personal' });

    await laptop.call('DELETE', '/sync');
    await laptop.call('PATCH', `/tasks/${task.id}`, { title: 'Renew passport, form filled in' });
    await laptop.call('POST', '/tasks', { title: 'Made while stopped' });
    await laptop.connect({ mode: 'personal' });
    expect(await laptop.titles()).toEqual(['Made while stopped', 'Renew passport, form filled in']);
    await phone.run();
    expect(await phone.titles()).toEqual(['Made while stopped', 'Renew passport, form filled in']);
  });

  it('sends what was on a device before it ever synced', async () => {
    const drive = createFakeDrive();
    const sam = drive.user('sam@example.com', 'Sam');
    const phone = device(drive, sam);
    await phone.call('POST', '/device/start', { name: 'Sam' });
    await phone.connect({ mode: 'personal' });
    const laptop = device(drive, sam);
    await laptop.call('POST', '/device/start', { name: 'Sam' });
    await laptop.call('POST', '/tasks', { title: 'Older than sync' });
    await laptop.connect({ mode: 'personal' });
    await phone.run();
    expect(await phone.titles()).toEqual(['Older than sync']);
  });

  it("keeps what another device adds to its old groups after they folded into the household's", async () => {
    const drive = createFakeDrive();
    const samToken = drive.user('sam@example.com', 'Sam');
    const aliToken = drive.user('ali@example.com', 'Ali');
    const sam = device(drive, samToken);
    await sam.call('POST', '/device/start', { name: 'Sam' });
    const { fileId } = (await sam.connect({ mode: 'create', name: 'Household' })).json.target;
    await sam.call('POST', '/sync/share', { token: samToken, email: 'ali@example.com', name: 'Ali' });
    await sam.run();
    // Ali's two devices share her own copy; the phone joins the household first.
    const phone = device(drive, aliToken);
    await phone.call('POST', '/device/start', { name: 'Ali' });
    await phone.connect({ mode: 'personal' });
    const tablet = device(drive, aliToken);
    await tablet.connect({ mode: 'personal' });
    drive.pick('ali@example.com', fileId);
    await phone.connect({ mode: 'join', fileId });

    const groupId = async (d: ReturnType<typeof device>, name: string) => ((await d.call('GET', '/groups')).json.groups as { id: string; name: string }[]).find((g) => g.name === name)!.id;
    const groceries = await groupId(tablet, 'Groceries');
    await tablet.call('POST', `/lists/${groceries}/items`, { name: 'Milk' });
    await tablet.call('POST', '/tasks', { title: 'Grocery run', listId: groceries });
    await tablet.call('POST', '/tasks', { title: 'Paint the shed', groupId: await groupId(tablet, 'Projects') });
    await tablet.connect({ mode: 'join', fileId });
    await sam.run();
    for (const d of [tablet, sam]) {
      const list = await groupId(d, 'Groceries');
      expect((await d.call('GET', `/lists/${list}`)).json.open.map((i: { name: string }) => i.name)).toEqual(['Milk']);
      const tasks = (await d.call('GET', '/tasks')).json.tasks as { title: string; listId: string | null; groupId: string | null }[];
      expect(tasks.find((t) => t.title === 'Grocery run')).toMatchObject({ listId: list });
      expect(tasks.find((t) => t.title === 'Paint the shed')).toMatchObject({ groupId: await groupId(d, 'Projects') });
    }
  });

  it('says when Google wants a fresh sign-in, and stops cleanly', async () => {
    const drive = createFakeDrive();
    const sam = drive.user('sam@example.com', 'Sam');
    const a = device(drive, sam);
    await a.call('POST', '/device/start', { name: 'Sam' });
    await a.connect({ mode: 'personal' });
    expect((await a.call('POST', '/sync/run', { token: 'token-expired-long-ago' })).json).toMatchObject({ error: 'Google needs you to sign in again.' });
    expect((await a.call('GET', '/sync')).json.error).toBe('Google needs you to sign in again.');
    expect((await a.call('DELETE', '/sync')).json).toMatchObject({ on: false });
    // The app goes on as before, and none of it leaves the device.
    const file = drive.files()[0];
    await a.call('POST', '/tasks', { title: 'Offline only' });
    expect(await a.titles()).toEqual(['Offline only']);
    expect(drive.files()[0]).toEqual(file);
  });
});

describe('who is in a household on Google Drive', () => {
  async function household() {
    const drive = createFakeDrive();
    const samToken = drive.user('sam@example.com', 'Sam');
    const kaiToken = drive.user('kai@example.com', 'Kai');
    const sam = device(drive, samToken);
    await sam.call('POST', '/device/start', { name: 'Sam' });
    const { fileId } = (await sam.connect({ mode: 'create', name: 'Household' })).json.target as { fileId: string };
    const share = async () => {
      expect((await sam.call('POST', '/sync/share', { token: samToken, email: 'kai@example.com', name: 'Kai' })).status).toBe(200);
      await sam.run();
      drive.pick('kai@example.com', fileId);
    };
    const people = async (d: ReturnType<typeof device>) => Object.fromEntries(((await d.call('GET', '/members')).json.members as { email: string; role: string }[]).map((m) => [m.email, m.role]));
    const remove = async (email: string) => {
      const { id } = ((await sam.call('GET', '/members')).json.members as { id: string; email: string }[]).find((m) => m.email === email)!;
      expect((await sam.call('DELETE', `/members/${id}`)).status).toBe(204);
      await sam.run();
    };
    return { drive, sam, samToken, kaiToken, fileId, share, people, remove };
  }

  it('keeps how someone set Amble up when they join', async () => {
    const { drive, kaiToken, fileId, share, sam } = await household();
    await share();
    const kai = device(drive, kaiToken);
    await kai.call('POST', '/device/start', { name: 'Kai' });
    await kai.call('PATCH', '/me', { smartAdd: false, dayFill: 'roomy', startMinutes: 30 });
    await kai.connect({ mode: 'join', fileId });
    expect(await kai.me()).toMatchObject({ email: 'kai@example.com', role: 'member', smartAdd: false, dayFill: 'roomy', startMinutes: 30 });
    // Another device of theirs takes what they have by now, over what it had on its own.
    await kai.call('PATCH', '/me', { dayFill: 'packed' });
    await kai.run();
    const tablet = device(drive, kaiToken);
    await tablet.call('POST', '/device/start', { name: 'Kai' });
    await tablet.call('PATCH', '/me', { dayFill: 'roomy', showStreaks: true });
    await tablet.connect({ mode: 'join', fileId });
    expect(await tablet.me()).toMatchObject({ smartAdd: false, dayFill: 'packed', showStreaks: true });
    await sam.run();
    expect(sam.db.$client.prepare(`SELECT smart_add AS smartAdd, day_fill AS dayFill FROM members WHERE email = 'kai@example.com'`).get()).toEqual({ smartAdd: 0, dayFill: 'packed' });
  });

  it("keeps someone who's taken out out: their device stops, with what it has, and the file goes from them", async () => {
    const { drive, sam, samToken, kaiToken, fileId, share, people, remove } = await household();
    await share();
    const kai = device(drive, kaiToken);
    await kai.connect({ mode: 'join', fileId });
    await kai.call('POST', '/tasks', { title: 'Water the plants' });
    await kai.run();
    await sam.run();
    await remove('kai@example.com');
    // Kai's phone hasn't heard, and changes a setting of theirs.
    await kai.call('PATCH', '/me', { smartAdd: false });
    const { json } = await kai.run();
    expect(json.error).toBe('Someone took you out of “Household”, so this device stopped syncing with it. What was here still is.');
    expect((await kai.call('GET', '/sync')).json).toMatchObject({ on: false, error: json.error });
    expect(await kai.me()).toMatchObject({ email: 'kai@example.com' });
    expect(await kai.titles()).toEqual(['Water the plants']);
    await sam.run();
    expect(await people(sam)).toEqual({ 'sam@example.com': 'admin' });
    // With the file still theirs to open, joining again says why not.
    expect((await kai.connect({ mode: 'join', fileId })).json.error).toMatch(/took you out of this household/);
    expect((await sam.call('POST', '/sync/unshare', { token: samToken, email: 'kai@example.com' })).status).toBe(200);
    expect((await sam.call('POST', '/sync/people', { token: samToken })).json.people).toHaveLength(1);
    // Usually the file's gone from them before their phone hears why. It says so, and goes on trying in case it's shared again.
    const tablet = device(drive, kaiToken);
    await share();
    await tablet.connect({ mode: 'join', fileId });
    await sam.run();
    await remove('kai@example.com');
    await sam.call('POST', '/sync/unshare', { token: samToken, email: 'kai@example.com' });
    expect((await tablet.run()).json.error).toMatch(/^“Household” isn't in this Google account any more/);
    expect((await tablet.call('GET', '/sync')).json.on).toBe(true);
    await share();
    expect((await tablet.run()).json.error).toBeNull();
    expect(await tablet.me()).toMatchObject({ email: 'kai@example.com', role: 'member' });
    await remove('kai@example.com');
    // Added again, they're back as anyone new is.
    await share();
    expect((await kai.connect({ mode: 'join', fileId })).json).toMatchObject({ on: true, error: null });
    await sam.run();
    expect(await people(sam)).toEqual({ 'sam@example.com': 'admin', 'kai@example.com': 'member' });
  });

  it('brings in someone it does not know as one more person, not an admin', async () => {
    const { drive, sam, kaiToken, fileId, share, people, remove } = await household();
    await share();
    await remove('kai@example.com');
    // On a new phone, and on one Amble was already used on alone, where Kai's the admin.
    for (const start of [false, true]) {
      const kai = device(drive, kaiToken);
      if (start) await kai.call('POST', '/device/start', { name: 'Kai' });
      expect((await kai.connect({ mode: 'join', fileId })).json).toMatchObject({ on: true, error: null });
      await sam.run();
      expect(await people(sam)).toEqual({ 'sam@example.com': 'admin', 'kai@example.com': 'member' });
      expect(await people(kai)).toEqual({ 'sam@example.com': 'admin', 'kai@example.com': 'member' });
      expect((await kai.call('GET', '/groups')).json.groups).toHaveLength(6);
      await remove('kai@example.com');
    }
  });

  it("keeps what's on someone's other device when the person they became here was taken out", async () => {
    const { drive, sam, kaiToken, fileId, share, people, remove } = await household();
    // Kai uses Amble alone on a phone and a tablet, with a private list on both. The phone joins.
    const [phone, tablet] = [device(drive, kaiToken), device(drive, kaiToken)];
    await phone.call('POST', '/device/start', { name: 'Kai' });
    const { group } = (await phone.call('POST', '/groups', { name: 'Surprises', private: true })).json;
    await phone.call('POST', '/tasks', { title: 'Cake for Sam', groupId: group.id });
    await phone.connect({ mode: 'personal' });
    await tablet.connect({ mode: 'personal' });
    await share();
    await phone.connect({ mode: 'join', fileId });
    await sam.run();
    await remove('kai@example.com');
    expect((await phone.run()).json.error).toMatch(/took you out/);
    // The tablet is still the person Kai was, whose place there was taken by the one who's out.
    expect((await tablet.connect({ mode: 'join', fileId })).json.error).toMatch(/took you out of this household/);
    expect(await tablet.titles()).toEqual(['Cake for Sam']);
    await share();
    expect((await tablet.connect({ mode: 'join', fileId })).json).toMatchObject({ on: true, error: null });
    expect(await tablet.titles()).toEqual(['Cake for Sam']);
    expect(await tablet.me()).toMatchObject({ email: 'kai@example.com', role: 'member' });
    await sam.run();
    expect(await people(sam)).toEqual({ 'sam@example.com': 'admin', 'kai@example.com': 'member' });
  });

  it('knows someone who goes from the household to their own copy and back, every time', async () => {
    const { drive, sam, kaiToken, fileId, share, people } = await household();
    const phone = device(drive, kaiToken);
    await phone.call('POST', '/device/start', { name: 'Kai' });
    await phone.connect({ mode: 'personal' });
    const { group } = (await phone.call('POST', '/groups', { name: 'Surprises', private: true })).json;
    await phone.call('POST', '/tasks', { title: 'Cake for Sam', groupId: group.id });
    await share();
    for (let i = 0; i < 3; i++) {
      expect((await phone.connect({ mode: 'join', fileId })).json, `back ${i}`).toMatchObject({ on: true, error: null });
      await sam.run();
      expect((await phone.run()).json.error).toBeNull();
      expect(await people(sam)).toEqual({ 'sam@example.com': 'admin', 'kai@example.com': 'member' });
      expect(await people(phone)).toEqual(await people(sam));
      expect(await phone.me()).toMatchObject({ email: 'kai@example.com', role: 'member' });
      expect(await phone.titles()).toEqual(['Cake for Sam']);
      expect(await sam.titles()).toEqual([]);
      await phone.call('DELETE', '/sync');
      expect((await phone.connect({ mode: 'personal' })).json).toMatchObject({ on: true, error: null });
      expect(await phone.me()).toMatchObject({ email: 'kai@example.com' });
      expect(await phone.titles()).toEqual(['Cake for Sam']);
    }
  });

  it('carries on as the same person when they were taken out and added again before their phone heard', async () => {
    const { drive, sam, kaiToken, fileId, share, people, remove } = await household();
    await share();
    const kai = device(drive, kaiToken);
    await kai.connect({ mode: 'join', fileId });
    const { group } = (await kai.call('POST', '/groups', { name: 'Surprises', private: true })).json;
    const { task } = (await kai.call('POST', '/tasks', { title: 'Cake for Sam', groupId: group.id, subtasks: ['Candles'] })).json;
    await kai.run();
    await sam.run();
    await remove('kai@example.com');
    await share();
    await kai.call('POST', '/tasks', { title: 'Tickets', groupId: group.id });
    expect((await kai.run()).json.error).toBeNull();
    // What's private to them is still theirs, from before and meanwhile.
    expect(await kai.titles()).toEqual(['Cake for Sam', 'Tickets']);
    expect((await kai.call('GET', `/tasks/${task.id}`)).json.task.subtasks).toHaveLength(1);
    await sam.run();
    expect(await sam.titles()).toEqual([]);
    expect((await kai.call('GET', '/groups')).json.groups.map((g: { name: string }) => g.name)).toContain('Surprises');
    expect(await kai.me()).toMatchObject({ email: 'kai@example.com', role: 'member' });
    expect(await people(kai)).toEqual({ 'sam@example.com': 'admin', 'kai@example.com': 'member' });
  });
});

describe("the household's AI model through Google Drive", () => {
  it('reaches every device, which use it unless they have their own', async () => {
    const drive = createFakeDrive();
    const sam = drive.user('sam@example.com', 'Sam Lee');
    const phone = device(drive, sam);
    await phone.call('POST', '/device/start', { name: 'Sam' });
    await phone.connect({ mode: 'personal' });
    const model = { provider: 'custom', model: 'shared', baseUrl: 'https://llm.test/v1', apiKey: 'sk-household', effort: 'default', monthlyCapUsd: 5, check: false };
    expect((await phone.call('PUT', '/ai/household', model)).json).toMatchObject({ ok: true });
    await phone.run();

    const laptop = device(drive, sam);
    await laptop.connect({ mode: 'personal' });
    expect((await laptop.call('GET', '/ai')).json).toMatchObject({ available: true, model: 'shared', source: 'household', settings: null, household: { modelName: 'shared' } });

    // Taken away on one, gone from the other with its next round.
    expect((await laptop.call('DELETE', '/ai/household')).status).toBe(204);
    await laptop.run();
    await phone.run();
    expect((await phone.call('GET', '/ai')).json).toMatchObject({ available: false, household: null });
  });
});
