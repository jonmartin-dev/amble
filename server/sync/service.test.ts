import { describe, expect, it } from 'vitest';
import { createAi } from '../ai/client.ts';
import { openDatabase } from '../db/index.ts';
import type { FileStore } from '../domain/files.ts';
import { createLocalApp, deviceAdopt, deviceConfig } from '../local.ts';
import { createLocalPush } from '../notify/local-push.ts';
import { createFakeDrive, type FakeDrive } from './fake-drive.ts';
import { createSyncService } from './service.ts';

const SCHEMA = '0010_sync';
const ORIGIN = 'https://amble.example';

const noFiles: FileStore = {
  save: async () => ({ sha256: '0'.repeat(64), size: 1 }),
  get: async () => null,
  sweep: async () => 0,
};

/** A phone or laptop running Amble with no server, syncing through the fake Drive. */
function device(drive: FakeDrive, token: string) {
  const db = openDatabase(':memory:');
  const config = deviceConfig(ORIGIN, '', 'America/Chicago');
  const sync = createSyncService({ db, schema: SCHEMA, fetchImpl: drive.fetch, adopt: deviceAdopt(db, config) });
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
