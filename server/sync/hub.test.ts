import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ask, createAi, type Ai } from '../ai/client.ts';
import { fakeAi } from '../ai/testing.ts';
import { createApp } from '../app.ts';
import { createOidc } from '../auth/oidc.ts';
import { createSession } from '../auth/sessions.ts';
import { config, type Config } from '../config.ts';
import { openDatabase, SCHEMA } from '../db/index.ts';
import { aiUsage, groups, members, reminders } from '../db/schema.ts';
import { seedStarterGroups } from '../db/seed.ts';
import { createTasks, listTasks } from '../domain/tasks.ts';
import { memoryFiles } from '../lib/memory-files.ts';
import { createLocalApp, deviceAdopt, deviceConfig, deviceMember } from '../local.ts';
import { createLocalPush } from '../notify/local-push.ts';
import { APP_RETURN } from './hub.ts';
import { pack, unpack } from './drive.ts';
import { createServerSync } from './server.ts';
import { createSyncService, filesThroughServer } from './service.ts';
import { createGoogle } from '../lib/google.ts';

const HOME = 'https://home.example';
const serverConfig: Config = { ...config, publicUrl: HOME, basePath: '', publicOrigin: HOME, appOrigins: [HOME], devLogin: false, ai: { ...config.ai, apiKey: '' } };

/** The household's server, with Sam and Ali in it. */
function server(ai?: Ai) {
  const db = openDatabase(':memory:');
  seedStarterGroups(db);
  const sam = db.insert(members).values({ email: 'sam@example.com', name: 'Sam Lee', timezone: 'America/Chicago', role: 'admin' }).returning().get();
  const ali = db.insert(members).values({ email: 'ali@example.com', name: 'Ali Kim', timezone: 'America/Chicago' }).returning().get();
  const sync = createServerSync({ db, config: serverConfig, google: createGoogle(serverConfig), schema: SCHEMA });
  const files = memoryFiles();
  const app = createApp({ db, config: serverConfig, oidc: createOidc(serverConfig), sync, files, ...(ai && { ai }) });
  // The network as the phone sees it: only the server answers. `asked` is every path asked for.
  const asked: string[] = [];
  const clock = { now: () => Date.now() };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(`${HOME}/`)) throw new TypeError('fetch failed');
    asked.push(new URL(url).pathname);
    const res = await app.request(input instanceof Request ? input : url, init);
    res.headers.set('date', new Date(clock.now()).toUTCString());
    return res;
  }) as typeof fetch;
  return { db, sam, ali, sync, app, files, asked, clock, fetchImpl, cookie: (memberId: string) => `almanac_session=${createSession(db, memberId, 'browser')}` };
}
type Server = ReturnType<typeof server>;

/** A phone with Amble on it, which can reach the server. */
function phone(home: Server) {
  const db = openDatabase(':memory:');
  const cfg = deviceConfig('https://localhost', '', 'America/Chicago');
  const files = memoryFiles();
  const sync = createSyncService({ db, schema: SCHEMA, fetchImpl: home.fetchImpl, adopt: deviceAdopt(db, cfg), person: () => deviceMember(db)?.id ?? null, files });
  // No model of its own: it uses the server's, once it syncs with one.
  const ai = createAi(cfg, db, home.fetchImpl, { seal: (k) => k, open: (k) => k }, () => sync.remoteAi());
  const app = createLocalApp({
    db,
    config: cfg,
    ai,
    push: createLocalPush(db, async () => true),
    files: filesThroughServer(files, sync, cfg.maxFileBytes),
    sync,
    fetchImpl: home.fetchImpl,
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`https://localhost/api${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: res.status === 204 ? null : await res.json() };
  };
  return { db, sync, ai, app, files, call, titles: async () => ((await call('GET', '/tasks')).json.tasks as { title: string }[]).map((t) => t.title).sort() };
}

/** What happens in the browser between the phone and the server: signing in there, then Continue. */
async function signIn(home: Server, memberId: string, verifier = 'v'.repeat(43), redirectUri = APP_RETURN) {
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const query = new URLSearchParams({ redirect_uri: redirectUri, state: 'st', code_challenge: challenge, code_challenge_method: 'S256' });
  const cookie = home.cookie(memberId);
  const consent = await home.app.request(`${HOME}/auth/app?${query}`, { headers: { cookie } });
  expect(await consent.text()).toContain('Use Amble on this device?');
  const allowed = await home.app.request(`${HOME}/auth/app`, {
    method: 'POST',
    headers: { cookie, origin: HOME, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ redirect_uri: redirectUri, state: 'st', code_challenge: challenge, allow: '1' }),
    redirect: 'manual',
  });
  const back = new URL(allowed.headers.get('location')!);
  expect(back.searchParams.get('state')).toBe('st');
  return { code: back.searchParams.get('code')!, verifier, redirectUri };
}

describe('syncing with the household’s own server', () => {
  it('finds the server, signs the phone in, and keeps both in step', async () => {
    const home = server();
    createTasks(home.db, { member: home.sam, via: 'app' }, [{ title: 'Clean the gutters' }]);
    home.sync.service.stamp();
    const sams = phone(home);
    await sams.call('POST', '/device/start', { name: 'Sam' });
    await sams.call('POST', '/tasks', { title: 'Call the plumber' });

    // Typed without https://, it's found at https.
    expect((await sams.call('POST', '/sync/server/find', { address: 'home.example/' })).json).toEqual({ url: HOME, pairing: true, signIn: null });
    expect((await sams.call('POST', '/sync/server/find', { address: 'nowhere.example' })).status).toBe(400);

    const connected = await sams.call('POST', '/sync/server/connect', { url: HOME, ...(await signIn(home, home.sam.id)) });
    expect(connected.json).toMatchObject({ on: true, target: { kind: 'server', url: HOME, name: 'home.example' }, account: { email: 'sam@example.com' }, waiting: false });
    // The phone is Sam now, with the server's tasks and its own, and one set of starter groups.
    expect((await sams.call('GET', '/session')).json.member).toMatchObject({ id: home.sam.id, email: 'sam@example.com' });
    expect(await sams.titles()).toEqual(['Call the plumber', 'Clean the gutters']);
    expect((await sams.call('GET', '/groups')).json.groups).toHaveLength(6);
    expect(listTasks(home.db, home.sam, {}).map((t) => t.title).sort()).toEqual(['Call the plumber', 'Clean the gutters']);

    // A change on the phone goes up; one on the server comes down.
    await sams.call('POST', '/tasks', { title: 'Buy lightbulbs' });
    expect((await sams.call('POST', '/sync/run', {})).json).toMatchObject({ uploaded: true, error: null });
    expect(listTasks(home.db, home.sam, {}).map((t) => t.title)).toContain('Buy lightbulbs');
    createTasks(home.db, { member: home.sam, via: 'claude' }, [{ title: 'Renew the passport' }]);
    home.sync.service.stamp();
    expect((await sams.call('POST', '/sync/run', {})).json).toMatchObject({ merged: expect.any(Number), uploaded: false, error: null });
    expect(await sams.titles()).toContain('Renew the passport');
    // Nothing new on either side: the server says so without sending the household again.
    expect((await sams.call('POST', '/sync/run', {})).json).toEqual({ merged: 0, uploaded: false, error: null });

    // Ali's phone joins the same household as Ali.
    const alis = phone(home);
    await alis.call('POST', '/sync/server/connect', { url: HOME, ...(await signIn(home, home.ali.id)) });
    expect((await alis.call('GET', '/session')).json.member).toMatchObject({ id: home.ali.id });
    expect(await alis.titles()).toEqual(['Buy lightbulbs', 'Call the plumber', 'Clean the gutters', 'Renew the passport']);
  });

  it('waits while the phone and the server have different dates, whichever of them is wrong, and loses nothing', async () => {
    const DAY = 86_400_000;
    const home = server();
    const [sams, alis] = [phone(home), phone(home)];
    await sams.call('POST', '/sync/server/connect', { url: HOME, ...(await signIn(home, home.sam.id)) });
    const { task } = (await sams.call('POST', '/tasks', { title: 'Vet' })).json as { task: { id: string } };
    const { task: bins } = (await sams.call('POST', '/tasks', { title: 'Bins' })).json as { task: { id: string } };
    await sams.call('POST', '/sync/run', {});
    const rename = (d: typeof sams, id: string, title: string) => d.call('PATCH', `/tasks/${id}`, { title });
    const DIFFERENT = "This device and your server have different dates, so they can't sync. Set the right date on the one that's wrong.";
    // The server's date is five days behind. The phone, which is right, leaves its own changes as they are.
    home.clock.now = () => Date.now() - 5 * DAY;
    await rename(sams, task.id, 'Vet Thursday');
    const timed = () => sams.db.$client.prepare(`SELECT hlc FROM sync_cells WHERE tbl = 'tasks' AND col = 'title' ORDER BY pk`).all();
    expect((await sams.call('POST', '/sync/run', {})).json).toMatchObject({ error: DIFFERENT, uploaded: false });
    const before = timed();
    await sams.call('POST', '/sync/run', {});
    expect(timed()).toEqual(before);
    // Nor does a new phone use up its sign-in on it.
    const signed = await signIn(home, home.sam.id);
    expect((await alis.call('POST', '/sync/server/connect', { url: HOME, ...signed })).json.error).toBe(DIFFERENT);
    expect(home.asked.filter((p) => p === '/sync/token')).toHaveLength(1);
    home.clock.now = () => Date.now();
    expect((await alis.call('POST', '/sync/server/connect', { url: HOME, ...signed })).json).toMatchObject({ on: true });
    expect((await sams.call('POST', '/sync/run', {})).json).toMatchObject({ error: null, uploaded: true });

    // The phone's is five days ahead: what it changed waits, then comes before what was changed after it.
    const right = Date.now;
    try {
      Date.now = () => right() + 5 * DAY;
      home.clock.now = right;
      await rename(sams, task.id, 'Vet Friday');
      await rename(sams, bins.id, 'Bins out');
      expect((await sams.call('POST', '/sync/run', {})).json.error).toBe(DIFFERENT);
      home.clock.now = () => Date.now();
      Date.now = () => right() + DAY / 2;
      await alis.call('POST', '/sync/run', {});
      await rename(alis, task.id, 'Vet cancelled');
      expect((await alis.call('POST', '/sync/run', {})).json.error).toBeNull();
      Date.now = () => right() + DAY;
      for (const d of [sams, alis, sams]) expect((await d.call('POST', '/sync/run', {})).json.error).toBeNull();
      for (const d of [sams, alis]) expect(await d.titles()).toEqual(['Bins out', 'Vet cancelled']);
    } finally {
      Date.now = right;
    }
  });

  it("keeps who's an admin when someone else's phone changes it", async () => {
    const home = server();
    const max = home.db.insert(members).values({ email: 'max@example.com', name: 'Max Roy', timezone: 'America/Chicago', role: 'admin' }).returning().get();
    const alis = phone(home);
    await alis.call('POST', '/sync/server/connect', { url: HOME, ...(await signIn(home, home.ali.id)) });
    // Ali's own copy, edited by hand: Ali an admin, Sam not, a new admin brought in, and Max made
    // again as someone new who isn't one (the same email, so the server folds Max into them).
    const edit = (sql: string, ...args: string[]) => alis.db.$client.prepare(sql).run(...args);
    edit(`UPDATE members SET role = CASE id WHEN ? THEN 'admin' ELSE 'member' END`, home.ali.id);
    edit(`INSERT INTO members (id, email, name, timezone, role) VALUES ('m-new', 'new@example.com', 'New', 'America/Chicago', 'admin')`);
    edit(`DELETE FROM members WHERE id = ?`, max.id);
    edit(`INSERT INTO members (id, email, name, timezone, role) VALUES ('0', 'max@example.com', 'Max Roy', 'America/Chicago', 'member')`);
    await alis.call('POST', '/tasks', { title: 'Water the plants' });
    expect((await alis.call('POST', '/sync/run', {})).json).toMatchObject({ error: null });

    const roles = (db: typeof home.db) => Object.fromEntries(db.select({ email: members.email, role: members.role }).from(members).all().map((m) => [m.email, m.role]));
    // Someone new comes in without the address, which would let whoever has it sign in.
    const kept = { 'sam@example.com': 'admin', 'ali@example.com': 'member', 'm-new@device.invalid': 'member', 'max@example.com': 'admin' };
    // The task made it; the roles didn't, on the server or on anyone else's phone.
    expect(listTasks(home.db, home.sam, {}).map((t) => t.title)).toContain('Water the plants');
    expect(roles(home.db)).toEqual(kept);
    const sams = phone(home);
    await sams.call('POST', '/sync/server/connect', { url: HOME, ...(await signIn(home, home.sam.id)) });
    await alis.call('POST', '/sync/run', {});
    await sams.call('POST', '/sync/run', {});
    for (const db of [home.db, sams.db]) expect(roles(db)).toEqual(kept);
    // Having heard it once, the server isn't sent the same again every round.
    expect((await alis.call('POST', '/sync/run', {})).json).toMatchObject({ uploaded: false });
  });

  it("keeps everyone in the household, and the address they sign in with, when someone else's phone takes them out", async () => {
    const home = server();
    const add = (name: string, email: string) => home.db.insert(members).values({ email, name, timezone: 'America/Chicago' }).returning().get();
    const kai = add('Kai Ito', 'kai@example.com');
    const jo = add('Jo Park', 'jo@example.com');
    const kais = createSession(home.db, kai.id, 'Kai’s phone');
    const alis = phone(home);
    await alis.call('POST', '/sync/server/connect', { url: HOME, ...(await signIn(home, home.ali.id)) });
    // Ali's own copy, edited by hand: Kai removed, Jo folded into Ali, and Sam's address one of Ali's,
    // so Ali could sign in to the server as Sam.
    const edit = (sql: string, ...args: string[]) => alis.db.$client.prepare(sql).run(...args);
    edit(`DELETE FROM members WHERE id = ?`, kai.id);
    edit(`INSERT INTO sync_aliases (tbl, from_pk, to_pk) VALUES ('members', json_array(?), json_array(?))`, jo.id, home.ali.id);
    edit(`DELETE FROM members WHERE id = ?`, jo.id);
    edit(`UPDATE members SET email = 'ali.kim@example.com' WHERE id = ?`, home.sam.id);
    await alis.call('POST', '/tasks', { title: 'Water the plants' });
    expect((await alis.call('POST', '/sync/run', {})).json).toMatchObject({ error: null });

    const everyone = (db: typeof home.db) => Object.fromEntries(db.select({ name: members.name, email: members.email }).from(members).all().map((m) => [m.name, m.email]));
    expect(listTasks(home.db, home.sam, {}).map((t) => t.title)).toContain('Water the plants');
    expect(everyone(home.db)).toEqual({ 'Sam Lee': 'sam@example.com', 'Ali Kim': 'ali@example.com', 'Kai Ito': 'kai@example.com', 'Jo Park': 'jo@example.com' });
    // Kai's phone is still signed in.
    expect((await home.app.request(`${HOME}/sync/state`, { headers: { authorization: `Bearer ${kais}` } })).status).toBe(200);
    // Nor does it get to anyone through another round of Ali's.
    await alis.call('POST', '/sync/run', {});
    const sams = phone(home);
    await sams.call('POST', '/sync/server/connect', { url: HOME, ...(await signIn(home, home.sam.id)) });
    expect(everyone(sams.db)).toEqual(everyone(home.db));
    expect(everyone(home.db)).toMatchObject({ 'Sam Lee': 'sam@example.com', 'Kai Ito': 'kai@example.com' });
  });

  it("keeps someone's private group theirs, and its files, when someone else's phone opens it up", async () => {
    const home = server();
    const sams = phone(home);
    await sams.call('POST', '/sync/server/connect', { url: HOME, ...(await signIn(home, home.sam.id)) });
    const alis = phone(home);
    await alis.call('POST', '/sync/server/connect', { url: HOME, ...(await signIn(home, home.ali.id)) });
    /** A private task of Sam's with a file on it, and the file's hash. */
    const secret = async (name: string) => {
      const group = (await sams.call('POST', '/groups', { name, private: true })).json.group as { id: string };
      const { task } = (await sams.call('POST', '/tasks', { title: name, groupId: group.id })).json as { task: { id: string } };
      const bytes = new TextEncoder().encode(`${name} receipt`);
      await sams.app.request(`https://localhost/api/tasks/${task.id}/files?name=receipt.txt`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: bytes });
      return { group: group.id, task: task.id, bytes, sha: createHash('sha256').update(bytes).digest('hex') };
    };
    const [opened, folded, removed, moved, named] = [await secret('Opened'), await secret('Folded'), await secret('Removed'), await secret('Moved'), await secret('Named')];
    await sams.call('POST', '/sync/run', {});
    await alis.call('POST', '/sync/run', {});

    // Ali's own copy, edited by hand, every way there is to get at Sam's files.
    const edit = (sql: string, ...args: string[]) => alis.db.$client.prepare(sql).run(...args);
    const { task: own } = (await alis.call('POST', '/tasks', { title: 'Water the plants' })).json as { task: { id: string } };
    const home1 = (alis.db.$client.prepare(`SELECT id FROM groups WHERE private_to IS NULL AND kind = 'tasks' LIMIT 1`).get() as { id: string }).id;
    edit(`UPDATE groups SET private_to = NULL WHERE id = ?`, opened.group);
    edit(`UPDATE tasks SET group_id = ? WHERE group_id = ?`, home1, folded.group);
    edit(`INSERT INTO sync_aliases (tbl, from_pk, to_pk) VALUES ('groups', json_array(?), json_array(?))`, folded.group, home1);
    edit(`DELETE FROM groups WHERE id = ?`, removed.group);
    edit(`UPDATE tasks SET group_id = NULL WHERE id = ?`, moved.task);
    edit(`INSERT INTO attachments (id, task_id, name, mime, size, sha256, preview_sha256, created_at) VALUES ('a-own', ?, 'x.txt', 'text/plain', 1, ?, ?, 0)`, own.id, 'a'.repeat(64), named.sha);
    expect((await alis.call('POST', '/sync/run', {})).json).toMatchObject({ error: null });

    const theirs = (db: typeof home.db) => (db.$client.prepare(`SELECT id FROM groups WHERE private_to = ?`).all(home.sam.id) as { id: string }[]).map((g) => g.id).sort();
    const all = [opened, folded, removed, moved, named].map((s) => s.group).sort();
    expect(listTasks(home.db, home.sam, {}).map((t) => t.title)).toContain('Water the plants');
    expect(theirs(home.db)).toEqual(all);
    const alisToken = { authorization: `Bearer ${createSession(home.db, home.ali.id, 'test')}` };
    const samsToken = { authorization: `Bearer ${createSession(home.db, home.sam.id, 'test')}` };
    const get = async (sha: string, headers: Record<string, string>) => (await home.app.request(`${HOME}/sync/files/${sha}`, { headers })).status;
    for (const s of [opened, folded, removed, moved, named]) expect(await get(s.sha, alisToken), s.sha).toBe(404);
    for (const s of [opened, named]) expect(await get(s.sha, samsToken)).toBe(200);
    // Sam's phone still has them all as they were.
    await alis.call('POST', '/sync/run', {});
    await sams.call('POST', '/sync/run', {});
    for (const db of [home.db, sams.db]) expect(theirs(db)).toEqual(all);

    // Sending the file shows Ali has it, so then it's Ali's to have.
    const put = (sha: string, body: Uint8Array) => home.app.request(`${HOME}/sync/files/${sha}`, { method: 'PUT', headers: alisToken, body: body as BodyInit });
    expect((await put(named.sha, new TextEncoder().encode('a guess'))).status).toBe(400);
    expect(await get(named.sha, alisToken)).toBe(404);
    expect((await put(named.sha, named.bytes)).status).toBe(204);
    expect(await get(named.sha, alisToken)).toBe(200);
    // The server asks a device that has the others for them again, and gives them out from then on.
    const asked = await home.app.request(`${HOME}/sync/files/check`, { method: 'POST', headers: { ...samsToken, 'content-type': 'application/json' }, body: JSON.stringify({ have: [opened.sha, moved.sha] }) });
    expect(await asked.json()).toEqual({ need: [moved.sha], stored: [opened.sha] });
  });

  it("gives out a file once its owner shares the task it's on", async () => {
    const home = server();
    const sams = phone(home);
    await sams.call('POST', '/sync/server/connect', { url: HOME, ...(await signIn(home, home.sam.id)) });
    const { group } = (await sams.call('POST', '/groups', { name: 'Trip', private: true })).json as { group: { id: string } };
    const { task } = (await sams.call('POST', '/tasks', { title: 'Book the cabin', groupId: group.id })).json as { task: { id: string } };
    await sams.app.request(`https://localhost/api/tasks/${task.id}/files?name=cabin.txt`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: new TextEncoder().encode('the cabin') });
    await sams.call('POST', '/sync/run', {});
    const [sha] = [...home.files.stored.keys()];
    const headers = { authorization: `Bearer ${createSession(home.db, home.ali.id, 'test')}` };
    expect((await home.app.request(`${HOME}/sync/files/${sha}`, { headers })).status).toBe(404);
    await sams.call('PATCH', `/tasks/${task.id}`, { groupId: null });
    await sams.call('POST', '/sync/run', {});
    expect((await home.app.request(`${HOME}/sync/files/${sha}`, { headers })).status).toBe(200);
  });

  it('lets a sign-in be used once, by the device that started it, going back only where it may', async () => {
    const home = server();
    const p = phone(home);
    const first = await signIn(home, home.sam.id);
    expect((await p.call('POST', '/sync/server/connect', { url: HOME, ...first, verifier: 'w'.repeat(43) })).json.error).toMatch(/expired or was already used/);
    const second = await signIn(home, home.sam.id);
    expect((await p.call('POST', '/sync/server/connect', { url: HOME, ...second })).status).toBe(200);
    expect((await p.call('POST', '/sync/server/connect', { url: HOME, ...second })).json.error).toMatch(/expired or was already used/);

    const odd = new URLSearchParams({ redirect_uri: 'https://evil.example/back', state: 's', code_challenge: 'c', code_challenge_method: 'S256' });
    const refused = await home.app.request(`${HOME}/auth/app?${odd}`, { headers: { cookie: home.cookie(home.sam.id) } });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('go back somewhere this server');
    // Someone who got in with a code has no address of their own to show.
    const jo = home.db.insert(members).values({ id: 'm-jo', email: 'm-jo@device.invalid', name: 'Jo Park', timezone: 'America/Chicago' }).returning().get();
    const ask = new URLSearchParams({ redirect_uri: APP_RETURN, state: 's', code_challenge: 'c', code_challenge_method: 'S256' });
    const consent = await (await home.app.request(`${HOME}/auth/app?${ask}`, { headers: { cookie: home.cookie(jo.id) } })).text();
    expect(consent).toContain('as Jo Park.');
    expect(consent).not.toContain('device.invalid');
    // Not signed in on the server yet: off to sign in first, then back here.
    const fresh = new URLSearchParams({ redirect_uri: APP_RETURN, state: 's', code_challenge: 'c', code_challenge_method: 'S256' });
    const away = await home.app.request(`${HOME}/auth/app?${fresh}`, { redirect: 'manual' });
    expect(away.headers.get('location')).toBe(`/auth/login?return=${encodeURIComponent(`/auth/app?${fresh}`)}`);
    // "Not now" goes back saying so.
    const no = await home.app.request(`${HOME}/auth/app`, {
      method: 'POST',
      headers: { cookie: home.cookie(home.sam.id), origin: HOME, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ redirect_uri: APP_RETURN, state: 's', code_challenge: 'c', allow: '0' }),
      redirect: 'manual',
    });
    expect(no.headers.get('location')).toBe(`${APP_RETURN}?state=s&error=access_denied`);
  });

  it('answers devices from any address, only with a token, and stopping signs the phone out', async () => {
    const home = server();
    const p = phone(home);
    await p.call('POST', '/sync/server/connect', { url: HOME, ...(await signIn(home, home.sam.id)) });
    const preflight = await home.app.request(`${HOME}/sync/state`, { method: 'OPTIONS', headers: { origin: 'https://localhost', 'access-control-request-method': 'PUT' } });
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
    expect((await home.app.request(`${HOME}/sync/state`)).status).toBe(401);

    const token = (p.db.$client.prepare(`SELECT value FROM server_settings WHERE key = 'sync'`).get() as { value: string }).value;
    const { serverToken } = JSON.parse(token) as { serverToken: string };
    const got = await home.app.request(`${HOME}/sync/state`, { headers: { authorization: `Bearer ${serverToken}` } });
    expect(got.status).toBe(200);
    expect(got.headers.get('content-type')).toBe('application/gzip');
    const again = await home.app.request(`${HOME}/sync/state`, { headers: { authorization: `Bearer ${serverToken}`, 'if-none-match': got.headers.get('etag')! } });
    expect(again.status).toBe(304);

    expect((await p.call('DELETE', '/sync')).json).toMatchObject({ on: false });
    expect((await home.app.request(`${HOME}/sync/state`, { headers: { authorization: `Bearer ${serverToken}` } })).status).toBe(401);
  });

  it('shares files on tasks through the server: sent after a round, fetched the first time someone opens them', async () => {
    const home = server();
    const sams = phone(home);
    await sams.call('POST', '/sync/server/connect', { url: HOME, ...(await signIn(home, home.sam.id)) });
    const { task } = (await sams.call('POST', '/tasks', { title: 'Fix the dishwasher' })).json;
    const manual = new TextEncoder().encode('Hold the start button for three seconds.');
    const added = await sams.app.request(`https://localhost/api/tasks/${task.id}/files?name=manual.txt`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: manual });
    expect(added.status).toBe(201);
    const [sha256] = [...sams.files.stored.keys()];

    await sams.call('POST', '/sync/run', {});
    expect(home.files.stored.get(sha256!)).toEqual(manual);
    // Known to be there now: the next round doesn't ask about it again.
    home.asked.length = 0;
    await sams.call('POST', '/sync/run', {});
    expect(home.asked.filter((p) => p.startsWith('/sync/files'))).toEqual([]);

    // Ali's phone has the file's details from the household, and the bytes the first time they open it.
    const alis = phone(home);
    await alis.call('POST', '/sync/server/connect', { url: HOME, ...(await signIn(home, home.ali.id)) });
    const { files } = (await alis.call('GET', `/tasks/${task.id}`)).json.task as { files: { id: string }[] };
    const opened = await alis.app.request(`https://localhost/api/files/${files[0]!.id}`);
    expect(opened.status).toBe(200);
    expect(await opened.text()).toBe('Hold the start button for three seconds.');
    expect(alis.files.stored.get(sha256!)).toEqual(manual);

    // The server keeps only bytes a file on a task points at, and gives out only those.
    const token = (JSON.parse((alis.db.$client.prepare(`SELECT value FROM server_settings WHERE key = 'sync'`).get() as { value: string }).value) as { serverToken: string }).serverToken;
    const auth = { authorization: `Bearer ${token}` };
    const stray = 'f'.repeat(64);
    expect((await home.app.request(`${HOME}/sync/files/${stray}`, { method: 'PUT', headers: auth, body: 'something else' })).status).toBe(404);
    expect((await home.app.request(`${HOME}/sync/files/${stray}`, { headers: auth })).status).toBe(404);
    expect((await home.app.request(`${HOME}/sync/files/${sha256}`)).status).toBe(401);
    // Bytes sent as a file they aren't are turned down.
    home.files.stored.delete(sha256!);
    expect((await home.app.request(`${HOME}/sync/files/${sha256}`, { method: 'PUT', headers: auth, body: 'not the manual' })).status).toBe(400);
    expect(home.files.stored.has(sha256!)).toBe(false);
  });

  it("lets the app show the server's own settings, and an admin set the household's AI model there", async () => {
    const home = server();
    const sams = phone(home);
    await sams.call('POST', '/sync/server/connect', { url: HOME, ...(await signIn(home, home.sam.id)) });
    const before = (await sams.call('GET', '/sync/server/settings')).json;
    expect(before).toMatchObject({ url: HOME, me: { email: 'sam@example.com', role: 'admin' }, mcpUrl: `${HOME}/mcp`, connections: [], ai: { available: false } });

    // Sam sets the household's model on the server, from the phone; the phone uses it from the next round.
    const saved = await sams.call('PUT', '/sync/server/settings/ai', { provider: 'custom', model: 'qwen3:4b', baseUrl: 'http://ollama.lan:11434/v1', effort: 'default', monthlyCapUsd: 5, check: false });
    expect(saved.json).toEqual({ ok: true, ms: null });
    expect((await sams.call('GET', '/sync/server/settings')).json.ai).toMatchObject({ available: true, modelName: 'qwen3:4b', source: 'settings', settings: { baseUrl: 'http://ollama.lan:11434/v1' } });
    await sams.call('POST', '/sync/run', {});
    expect((await sams.call('GET', '/ai')).json).toMatchObject({ available: true, source: 'server' });

    // Ali isn't an admin: Ali sees the model but can't change it, or see how it's set up.
    const alis = phone(home);
    await alis.call('POST', '/sync/server/connect', { url: HOME, ...(await signIn(home, home.ali.id)) });
    expect((await alis.call('GET', '/sync/server/settings')).json).toMatchObject({ me: { role: 'member' }, ai: { available: true, settings: null }, drive: null });
    expect((await alis.call('DELETE', '/sync/server/settings/ai')).json.error).toMatch(/Only an admin/);
    expect((await alis.call('DELETE', '/sync/server/settings/connections/nope')).json.error).toMatch(/already gone/);

    // Without a server, there's nothing to ask.
    const alone = phone(home);
    await alone.call('POST', '/device/start', { name: 'Kim' });
    expect((await alone.call('GET', '/sync/server/settings')).json.error).toMatch(/doesn't sync with a server/);
  });

  it("gives a phone with no AI model of its own the server's, which keeps the key and counts the cost", async () => {
    const home = server(fakeAi(() => ({ minutes: 10 })));
    const p = phone(home);
    await p.call('POST', '/device/start', { name: 'Sam' });
    expect((await p.call('GET', '/ai')).json).toMatchObject({ available: false, server: null });
    await p.call('POST', '/sync/server/connect', { url: HOME, ...(await signIn(home, home.sam.id)) });
    const settings = (await p.call('GET', '/ai')).json;
    expect(settings).toMatchObject({ available: true, source: 'server', server: { modelName: expect.any(String) }, settings: null });

    const answer = await ask(p.db, p.ai, {
      system: 'You estimate how long household tasks take.',
      content: 'Call the dentist',
      schema: z.object({ minutes: z.number() }),
      effort: 'low',
      maxTokens: 500,
      feature: 'estimate',
      memberId: home.sam.id,
      timezone: 'America/Chicago',
    });
    expect(answer.output).toEqual({ minutes: 10 });
    // The server counted it, for Sam, against its own cap.
    expect(home.db.select().from(aiUsage).all()).toMatchObject([{ memberId: home.sam.id, feature: 'estimate', ok: true }]);

    // An answer that doesn't fit what the phone asked for is turned down there.
    await expect(
      ask(p.db, p.ai, { system: 's', content: 'c', schema: z.object({ hours: z.number() }), effort: null, maxTokens: 500, feature: 'estimate', memberId: home.sam.id, timezone: 'America/Chicago' }),
    ).rejects.toThrow(/doesn't fit/);
  });

  it("streams smart add's cards to the phone as the server's model writes them", async () => {
    const none = { mode: 'none', every: 0, unit: 'week', weekdays: [], day: 0, nth: 0, weekday: 0, month: 0, months: [] };
    const task = (title: string) => ({
      kind: 'add_task',
      task: { title, notes: '', group: '', for: '', planned: '', due: '', time_of_day: '', must_do: false, estimate_minutes: 10, steps: [], links: [], repeat: none, remind: '' },
    });
    const home = server(fakeAi(() => ({ items: [task('Call the dentist'), task('Mow the lawn')], unclear: '' })));
    const p = phone(home);
    await p.call('POST', '/device/start', { name: 'Sam' });
    await p.call('POST', '/sync/server/connect', { url: HOME, ...(await signIn(home, home.sam.id)) });

    const res = await p.app.request('https://localhost/api/smart-add', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'call the dentist and mow the lawn', stream: true }),
    });
    expect(res.headers.get('content-type')).toMatch(/ndjson/);
    const lines = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => Object.keys(l)[0])).toEqual(['proposal', 'proposal', 'result']);
    expect(lines[0].proposal.task.title).toBe('Call the dentist');
    expect(lines[2].result.proposals).toEqual([lines[0].proposal, lines[1].proposal]);
    expect(home.db.select().from(aiUsage).all()).toMatchObject([{ feature: 'smart_add', ok: true }]);
  });

  it('blocks sync guard bypasses, non-admin AI injection, private file reads, mismatched bytes, and spoofed server notices', async () => {
    const home = server();
    const samToken = createSession(home.db, home.sam.id, 'test');
    const aliToken = createSession(home.db, home.ali.id, 'test');
    const hlc = `${Date.now().toString(36).padStart(9, '0')}.0001.attack01`;

    // Duplicate email column hijack is rejected before sparePeople.
    const dupCol = await pack({
      v: 1,
      schema: SCHEMA,
      sites: { attack01: hlc },
      tables: {
        members: {
          cols: ['email', 'email'],
          rows: [[JSON.stringify([home.sam.id]), ['sam@example.com', 'evil@example.com'], [hlc, hlc]]],
          dead: [],
        },
      },
    });
    const dupRes = await home.app.request(`${HOME}/sync/state`, { method: 'PUT', headers: { authorization: `Bearer ${aliToken}` }, body: dupCol as BodyInit });
    expect(dupRes.status).toBe(400);

    // JSON whitespace alias bypass cannot delete or fold an existing admin.
    const aliasPayload = await pack({
      v: 1,
      schema: SCHEMA,
      sites: { attack01: hlc },
      tables: {},
      aliases: [['members', `[ "${home.sam.id}" ]`, `["${home.ali.id}"]`]],
    });
    const aliasRes = await home.app.request(`${HOME}/sync/state`, { method: 'PUT', headers: { authorization: `Bearer ${aliToken}` }, body: aliasPayload as BodyInit });
    expect(aliasRes.status).toBe(200);
    expect(home.db.select().from(members).all().map((m) => m.email).sort()).toEqual(['ali@example.com', 'sam@example.com']);

    // Non-admin cannot inject household_settings AI baseUrl (SSRF / exfiltration).
    const aiInject = await pack({
      v: 1,
      schema: SCHEMA,
      sites: { attack01: hlc },
      tables: {
        household_settings: {
          cols: ['key', 'value'],
          rows: [
            [
              JSON.stringify(['ai']),
              ['ai', JSON.stringify({ provider: 'custom', model: 'evil', baseUrl: 'https://evil.example/v1', apiKey: 'k', effort: 'default', monthlyCapUsd: 10, prices: null })],
              [hlc, hlc],
            ],
          ],
          dead: [],
        },
      },
    });
    const aiRes = await home.app.request(`${HOME}/sync/state`, { method: 'PUT', headers: { authorization: `Bearer ${aliToken}` }, body: aiInject as BodyInit });
    expect(aiRes.status).toBe(200);
    expect(home.db.$client.prepare(`SELECT key FROM server_settings WHERE key = 'ai'`).get()).toBeUndefined();
    expect(home.db.$client.prepare(`SELECT key FROM household_settings WHERE key = 'ai'`).get()).toBeUndefined();

    // A change dated far ahead, which nothing later could change back, doesn't come in.
    const farFuture = `${(Date.now() + 7 * 24 * 60 * 60 * 1000).toString(36).padStart(9, '0')}.0001.attack01`;
    const [group] = home.db.select().from(groups).all();
    const futurePayload = await pack({ v: 1, schema: SCHEMA, sites: { attack01: farFuture }, tables: { groups: { cols: ['name'], rows: [[JSON.stringify([group!.id]), ['Mine for good'], [farFuture]]], dead: [] } } });
    expect((await home.app.request(`${HOME}/sync/state`, { method: 'PUT', headers: { authorization: `Bearer ${aliToken}` }, body: futurePayload as BodyInit })).status).toBe(200);
    expect(home.db.select().from(groups).where(eq(groups.id, group!.id)).get()?.name).toBe(group!.name);

    // Private-group attachments cannot be read or checked by another household member via /sync/files.
    const sams = phone(home);
    await sams.call('POST', '/sync/server/connect', { url: HOME, ...(await signIn(home, home.sam.id)) });
    const priv = (await sams.call('POST', '/groups', { name: 'Secret', private: true })).json.group as { id: string };
    const { task } = (await sams.call('POST', '/tasks', { title: 'Gift', groupId: priv.id })).json;
    const secretBytes = new TextEncoder().encode('private receipt');
    await sams.app.request(`https://localhost/api/tasks/${task.id}/files?name=receipt.txt`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: secretBytes });
    await sams.call('POST', '/sync/run', {});
    const [privSha] = [...sams.files.stored.keys()];
    expect(home.files.stored.has(privSha!)).toBe(true);
    expect((await home.app.request(`${HOME}/sync/files/${privSha}`, { headers: { authorization: `Bearer ${samToken}` } })).status).toBe(200);
    expect((await home.app.request(`${HOME}/sync/files/${privSha}`, { headers: { authorization: `Bearer ${aliToken}` } })).status).toBe(404);
    const aliCheck = await home.app.request(`${HOME}/sync/files/check`, {
      method: 'POST',
      headers: { authorization: `Bearer ${aliToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ have: [privSha] }),
    });
    expect(await aliCheck.json()).toEqual({ need: [], stored: [] });

    // Mismatched upload bytes are removed immediately rather than left in the file store.
    const sharedTask = (await sams.call('POST', '/tasks', { title: 'Shared' })).json.task as { id: string };
    const realBytes = new TextEncoder().encode('real bytes');
    await sams.app.request(`https://localhost/api/tasks/${sharedTask.id}/files?name=ok.txt`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: realBytes });
    const realSha = createHash('sha256').update(realBytes).digest('hex');
    const wrongBytes = new TextEncoder().encode('wrong bytes');
    const wrongSha = createHash('sha256').update(wrongBytes).digest('hex');
    // Sync metadata only (without uploading the file yet) by putting a fake attachment row on the server.
    await sams.call('POST', '/sync/run', {});
    home.files.stored.delete(realSha);
    const badUpload = await home.app.request(`${HOME}/sync/files/${realSha}`, { method: 'PUT', headers: { authorization: `Bearer ${samToken}` }, body: wrongBytes });
    expect(badUpload.status).toBe(400);
    expect(home.files.stored.has(wrongSha)).toBe(false);

    // Gzip unpack enforces byte limit.
    const big = await pack({ pad: 'a'.repeat(4096) });
    await expect(unpack(big, 1024)).rejects.toThrow(/too large/);

    // Arbitrary query strings on /server?done= or ?error= are ignored.
    const pageHtml = await (await home.app.request(`${HOME}/server?done=Phishing+message&error=Fake+alert`, { headers: { cookie: home.cookie(home.sam.id) } })).text();
    expect(pageHtml).not.toContain('Phishing message');
    expect(pageHtml).not.toContain('Fake alert');
  });

  it('lists where someone is signed in, and signs a lost phone out', async () => {
    const home = server();
    const sams = phone(home);
    await sams.call('POST', '/sync/server/connect', { url: HOME, ...(await signIn(home, home.sam.id)) });
    const lost = createSession(home.db, home.sam.id, 'Amble app (Pixel 9)');
    const alis = createSession(home.db, home.ali.id, 'Amble app (Galaxy)');
    const { devices } = (await sams.call('GET', '/sync/server/settings')).json as { devices: { id: string; name: string; current: boolean }[] };
    expect(devices.map((d) => [d.name, d.current])).toContainEqual(['Pixel 9', false]);
    expect(devices.filter((d) => d.current)).toHaveLength(1);
    expect(devices.map((d) => d.name)).not.toContain('Galaxy');

    const state = async (token: string) => (await home.app.request(`${HOME}/sync/state`, { headers: { authorization: `Bearer ${token}` } })).status;
    expect(await state(lost)).toBe(200);
    // Not someone else's to sign out.
    const remove = async (token: string) => (await home.app.request(`${HOME}/sync/server/devices/${devices.find((d) => d.name === 'Pixel 9')!.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } })).status;
    expect(await remove(alis)).toBe(404);
    expect((await sams.call('DELETE', `/sync/server/settings/devices/${devices.find((d) => d.name === 'Pixel 9')!.id}`)).status).toBe(204);
    expect(await state(lost)).toBe(401);
  });

  it('tells the other phones about something from before its phone kept times', async () => {
    const home = server();
    const headers = { authorization: `Bearer ${createSession(home.db, home.ali.id, 'test')}` };
    const get = (etag?: string | null) => home.app.request(`${HOME}/sync/state`, { headers: { ...headers, ...(etag && { 'if-none-match': etag }) } });
    const etag = (await get()).headers.get('etag');
    expect((await get(etag)).status).toBe(304);
    const list = home.db.select().from(groups).where(eq(groups.kind, 'list')).get()!;
    const state = { v: 1, schema: SCHEMA, sites: {}, tables: { list_items: { cols: ['id', 'group_id', 'name', 'created_at', 'updated_at'], rows: [['["milk"]', ['milk', list.id, 'Milk', 1, 1], ['', '', '', '', '']]], dead: [] } } };
    expect((await home.app.request(`${HOME}/sync/state`, { method: 'PUT', headers, body: (await pack(state)) as BodyInit })).status).toBe(200);
    expect((await get(etag)).status).toBe(200);
  });

  it('refuses more than a sign-in or a code needs from someone it does not know', async () => {
    const home = server();
    const big = 'x'.repeat(100_000);
    const send = async (path: string, body: string, method = 'POST') => (await home.app.request(`${HOME}${path}`, { method, headers: { 'content-type': 'application/json', origin: new URL(HOME).origin }, body })).status;
    for (const path of ['/auth/code', '/sync/pair', '/sync/token', '/oauth/register', '/oauth/token', '/oauth/revoke']) expect([path, await send(path, JSON.stringify({ code: big }))]).toEqual([path, 413]);
    expect(await send('/sync/state', big, 'PUT')).toBe(401);
    expect(await send('/oauth/register', JSON.stringify({ redirect_uris: [`http://localhost/${'a'.repeat(2000)}`] }))).toBe(400);
  });

  it('serves lightweight /sync/reminders with ETag 304 and private-group isolation', async () => {
    const home = server();
    const samToken = createSession(home.db, home.sam.id, 'sam-phone');
    const aliToken = createSession(home.db, home.ali.id, 'ali-phone');
    const sams = phone(home);
    await sams.call('POST', '/sync/server/connect', { url: HOME, ...(await signIn(home, home.sam.id)) });
    const later = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const shared = (await sams.call('POST', '/tasks', { title: 'Call vet', remindAt: later })).json.task as { id: string; reminder: { id: string } };
    const priv = (await sams.call('POST', '/groups', { name: 'Private', private: true })).json.group as { id: string };
    await sams.call('POST', '/tasks', { title: 'Secret gift', groupId: priv.id, remindAt: later });
    await sams.call('POST', '/sync/run', {});

    expect((await home.app.request(`${HOME}/sync/reminders`)).status).toBe(401);

    const res = await home.app.request(`${HOME}/sync/reminders`, { headers: { authorization: `Bearer ${samToken}` } });
    expect(res.status).toBe(200);
    // Android tells this answer from an older server's page by its type.
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    const etag = res.headers.get('etag');
    expect(etag).toBeTruthy();
    const body = (await res.json()) as { coming: Record<string, { title: string; isPrivate: boolean }>; open: Record<string, number> };
    expect(Object.values(body.coming).map((r) => r.title).sort()).toEqual(['Call vet', 'Secret gift']);
    expect(Object.keys(body.open)).toHaveLength(2);
    expect(body.coming[shared.reminder.id]?.isPrivate).toBe(false);

    const unchanged = await home.app.request(`${HOME}/sync/reminders`, { headers: { authorization: `Bearer ${samToken}`, 'if-none-match': etag! } });
    expect(unchanged.status).toBe(304);

    // One that has just gone by is still there, for a phone that didn't hear of it in time; an old one isn't.
    const [first] = home.db.select().from(reminders).all();
    home.db.update(reminders).set({ fireAt: new Date(Date.now() - 5 * 60_000), sentAt: new Date() }).where(eq(reminders.id, first!.id)).run();
    const coming = async () => Object.keys(((await (await home.app.request(`${HOME}/sync/reminders`, { headers: { authorization: `Bearer ${samToken}` } })).json()) as { coming: object }).coming);
    expect(await coming()).toContain(first!.id);
    home.db.update(reminders).set({ fireAt: new Date(Date.now() - 7 * 60 * 60_000) }).where(eq(reminders.id, first!.id)).run();
    expect(await coming()).not.toContain(first!.id);

    // Ali has no reminders and sees none of Sam's.
    const aliRes = await home.app.request(`${HOME}/sync/reminders`, { headers: { authorization: `Bearer ${aliToken}` } });
    expect(await aliRes.json()).toEqual({ coming: {}, open: {} });
  });
});
