import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createAi } from '../ai/client.ts';
import { createApp } from '../app.ts';
import { isDeviceEmail, upsertMember } from '../auth/members.ts';
import { makeCode } from '../auth/pairing.ts';
import { createOidc } from '../auth/oidc.ts';
import { config, type Config } from '../config.ts';
import { openDatabase, SCHEMA } from '../db/index.ts';
import { attachments, members, pairCodes, syncAliases, tasks } from '../db/schema.ts';
import { seedStarterGroups } from '../db/seed.ts';
import { createTasks, listTasks } from '../domain/tasks.ts';
import { createGoogle } from '../lib/google.ts';
import { memoryFiles } from '../lib/memory-files.ts';
import { createLocalApp, deviceAdopt, deviceConfig, deviceMember } from '../local.ts';
import { createLocalPush } from '../notify/local-push.ts';
import { createFakeDrive, type FakeDrive } from './fake-drive.ts';
import { createServerSync } from './server.ts';
import { createSyncService, JOIN_PROPERTY, SERVER_PROPERTY } from './service.ts';

const HOME = 'https://home.example';
// No sign-in provider: codes are the only way in.
const serverConfig: Config = {
  ...config,
  publicUrl: HOME,
  basePath: '',
  publicOrigin: HOME,
  appOrigins: [HOME],
  devLogin: false,
  secret: 'server-secret',
  oidc: { ...config.oidc, clientId: '', clientSecret: '' },
  ai: { ...config.ai, apiKey: '' },
};

/** A household's new server, with nobody in it yet. */
function server() {
  const db = openDatabase(':memory:');
  seedStarterGroups(db);
  const sync = createServerSync({ db, config: serverConfig, google: createGoogle(serverConfig), schema: SCHEMA });
  const files = memoryFiles();
  const app = createApp({ db, config: serverConfig, oidc: createOidc(serverConfig), sync, files });
  return { db, app, sync, files };
}
type Server = ReturnType<typeof server>;

/** A phone with Amble on it, which reaches the server, and Google Drive if it's given one. `down` stands in for a connection that drops. */
function phone(home: Server, drive?: FakeDrive, token = '', down: (method: string, path: string) => boolean = () => false) {
  const db = openDatabase(':memory:');
  const files = memoryFiles();
  const cfg = deviceConfig('https://localhost', '', 'America/Chicago');
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(`${HOME}/`)) {
      if (down(init?.method ?? 'GET', url.slice(HOME.length))) throw new TypeError('fetch failed');
      return home.app.request(input instanceof Request ? input : url, init);
    }
    if (drive) return drive.fetch(input, init);
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  const sync = createSyncService({ db, schema: SCHEMA, fetchImpl, adopt: deviceAdopt(db, cfg), person: () => deviceMember(db)?.id ?? null, files });
  const app = createLocalApp({
    db,
    config: cfg,
    ai: createAi(cfg, db, fetchImpl, { seal: (k) => k, open: (k) => k }),
    push: createLocalPush(db, async () => true),
    files,
    sync,
    fetchImpl,
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`https://localhost/api${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: res.status === 204 ? null : await res.json() };
  };
  return {
    db,
    files,
    call,
    me: async () => (await call('GET', '/session')).json.member,
    titles: async () => ((await call('GET', '/tasks')).json.tasks as { title: string }[]).map((t) => t.title).sort(),
    pair: (code: string, name?: string) => call('POST', '/sync/server/pair', { url: HOME, code, name }),
    code: async (whom: 'me' | 'someone') => (await call('POST', '/sync/server/settings/codes', { for: whom })).json as { code: string; link: string },
    connect: (how: Record<string, unknown>) => call('POST', '/sync/connect', { token, ...how }),
    run: () => call('POST', '/sync/run', token ? { token } : {}),
  };
}

const adminCode = (home: Server) => makeCode(home.db, { kind: 'invite', role: 'admin', by: null }).code;
/** Every task on the server, whoever it's for. */
const onServer = (home: Server) => home.db.select({ title: tasks.title }).from(tasks).all().map((t) => t.title).sort();

describe('getting into a server with a code', () => {
  it("lets the first phone in as the admin with the setup script's code, and that phone brings in the next", async () => {
    const home = server();
    const jos = phone(home);
    await jos.call('POST', '/device/start', { name: 'Jo' });
    await jos.call('POST', '/tasks', { title: 'Fix the fence' });
    const code = adminCode(home);
    expect((await jos.pair(code)).json).toMatchObject({ on: true, target: { kind: 'server', url: HOME } });
    // The server has Jo now, as the phone made them, and an admin.
    const jo = await jos.me();
    expect(home.db.select().from(members).where(eq(members.id, jo.id)).get()).toMatchObject({ name: 'Jo', role: 'admin' });
    expect(listTasks(home.db, jo, {}).map((t) => t.title)).toEqual(['Fix the fence']);
    // Each code works once.
    expect((await phone(home).pair(code, 'Someone')).json.error).toMatch(/doesn't work/);

    // A code for someone new, typed in on a new phone that has nobody on it yet: it asks for a name first.
    const invite = await jos.code('someone');
    expect(invite.link).toBe(`${HOME}/?join=${invite.code}`);
    const kais = phone(home);
    expect((await kais.pair(invite.code)).json).toMatchObject({ needName: true });
    expect((await kais.pair(invite.code, 'Kai')).json).toMatchObject({ on: true });
    expect(await kais.me()).toMatchObject({ name: 'Kai', role: 'member' });
    expect(await kais.titles()).toEqual(['Fix the fence']);
  });

  it("signs another of someone's devices in as them, and a browser on the server's pages", async () => {
    const home = server();
    const jos = phone(home);
    await jos.call('POST', '/device/start', { name: 'Jo' });
    await jos.pair(adminCode(home));
    const jo = await jos.me();

    const laptop = phone(home);
    expect((await laptop.pair((await jos.code('me')).code)).json).toMatchObject({ on: true });
    expect((await laptop.me()).id).toBe(jo.id);

    // A browser, for the server's own page or an assistant's consent.
    const { code } = await jos.code('me');
    const signedIn = await home.app.request(`${HOME}/auth/code`, {
      method: 'POST',
      headers: { origin: HOME, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: code.toLowerCase().replace('-', ' '), return: '/server' }),
      redirect: 'manual',
    });
    expect(signedIn.headers.get('location')).toBe('/server');
    const cookie = signedIn.headers.get('set-cookie')!.split(';')[0]!;
    const page = await (await home.app.request(`${HOME}/server`, { headers: { cookie } })).text();
    expect(page).toContain('Signed in as Jo');
    // Only an admin's code brings in someone new.
    const kais = phone(home);
    await kais.pair((await jos.code('someone')).code, 'Kai');
    expect((await kais.call('POST', '/sync/server/settings/codes', { for: 'someone' })).json.error).toMatch(/Only an admin/);
  });

  it("sends sign-in to codes when there's no sign-in provider, and turns away a run of wrong ones", async () => {
    const home = server();
    const login = await home.app.request(`${HOME}/auth/login?return=/server`, { redirect: 'manual' });
    expect(login.headers.get('location')).toBe('/auth/signin?return=%2Fserver');
    const signin = await home.app.request(`${HOME}/auth/signin`);
    expect(await signin.text()).toContain('ABCD-EFGH');
    expect(signin.headers.get('content-security-policy')).toContain("default-src 'none'");

    const p = phone(home);
    for (let i = 0; i < 10; i++) expect((await p.pair('WRNG-CODE', 'X')).status).toBe(400);
    // Even the right code waits now.
    expect((await p.pair(adminCode(home), 'X')).json.error).toMatch(/Too many/);

    // Through a proxy, the address it saw counts, not one the caller made up for each guess.
    const guess = (claimed: string, real: string) =>
      home.app.request(`${HOME}/sync/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': `${claimed}, ${real}` },
        body: JSON.stringify({ code: 'WRNG-CODE', name: 'X' }),
      });
    for (let i = 0; i < 10; i++) expect((await guess(`203.0.113.${i}`, '100.64.0.9')).status).toBe(400);
    expect((await guess('203.0.113.99', '100.64.0.9')).status).toBe(429);
    expect((await guess('203.0.113.99', '100.64.0.10')).status).toBe(400);
  });

  it('runs out', async () => {
    const home = server();
    const old = makeCode(home.db, { kind: 'invite', role: 'member', by: null }, Date.now() - 11 * 60_000);
    expect((await phone(home).pair(old.code, 'Kai')).json.error).toMatch(/doesn't work/);
    expect(home.db.select().from(pairCodes).all()).toHaveLength(1);
  });

  it('refuses account takeover or admin escalation through member invites and shares rate limits across endpoints', async () => {
    const home = server();
    const jos = phone(home);
    await jos.call('POST', '/device/start', { name: 'Jo' });
    await jos.pair(adminCode(home));
    const jo = await jos.me();

    // A single-use "someone new" invite never logs into an existing admin or member.
    const single = await jos.code('someone');
    const hijack = await home.app.request(`${HOME}/sync/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: single.code, person: { id: jo.id, name: 'Mallory', email: jo.email } }),
    });
    expect(hijack.status).toBe(200);
    const created = (await hijack.json()) as { member: { id: string; email: string } };
    expect(created.member.id).not.toBe(jo.id);
    expect(home.db.select().from(members).where(eq(members.id, created.member.id)).get()?.role).toBe('member');

    // Nor does one keep an address that's only claimed: whoever has it is someone else when they sign in.
    const claims = { code: (await jos.code('someone')).code, person: { id: 'p-new', name: 'Mallory', email: 'boss@example.com' } };
    const claimed = await home.app.request(`${HOME}/sync/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(claims) });
    expect(((await claimed.json()) as { member: unknown }).member).toMatchObject({ id: 'p-new', email: 'p-new@device.invalid' });
    expect(upsertMember(home.db, { ...serverConfig, adminEmails: ['boss@example.com'] }, { email: 'boss@example.com', name: 'The boss' }).id).not.toBe('p-new');
    expect(home.db.select().from(members).where(eq(members.id, 'p-new')).get()?.role).toBe('member');

    // A multi-use household migration invite refuses any attempt to claim an admin row.
    const household = makeCode(home.db, { kind: 'invite', role: 'member', by: jo.id, household: true });
    // That goes for a row that was folded into an admin's too, which any device in the household can say one was.
    home.db.insert(syncAliases).values({ tbl: 'members', fromPk: '["p-other"]', toPk: JSON.stringify([jo.id]) }).run();
    for (const person of [{ id: jo.id, name: 'Jo', email: jo.email }, { id: 'p-other', name: 'Mallory', email: 'p-other@device.invalid' }]) {
      const escalate = await home.app.request(`${HOME}/sync/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: household.code, person }),
      });
      expect(escalate.status).toBe(400);
      expect(((await escalate.json()) as { error: string }).error).toMatch(/an admin there/);
    }

    // Wrong guesses on /auth/code and /sync/pair share one 10-guess bucket per address.
    const ip = '100.64.9.9';
    for (let i = 0; i < 6; i++) {
      await home.app.request(`${HOME}/auth/code`, {
        method: 'POST',
        headers: { origin: HOME, 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': ip },
        body: new URLSearchParams({ code: 'WRNG-CODE' }),
      });
    }
    for (let i = 0; i < 4; i++) {
      const r = await home.app.request(`${HOME}/sync/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
        body: JSON.stringify({ code: 'WRNG-CODE', name: 'X' }),
      });
      expect(r.status).toBe(400);
    }
    const blocked = await home.app.request(`${HOME}/sync/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
      body: JSON.stringify({ code: 'WRNG-CODE', name: 'X' }),
    });
    expect(blocked.status).toBe(429);
  });
});

describe('a household moving from Google Drive to its own server', () => {
  it('keeps the Drive file in step from the first phone to move, and lets the rest follow with a tap', async () => {
    const home = server();
    const drive = createFakeDrive();
    const samToken = drive.user('sam@example.com', 'Sam Lee');
    const aliToken = drive.user('ali@example.com', 'Ali Kim');
    const sams = phone(home, drive, samToken);
    const alis = phone(home, drive, aliToken);
    await sams.call('POST', '/device/start', { name: 'Sam' });
    const fileId = (await sams.connect({ mode: 'create', name: "Sam's Amble household" })).json.target.fileId;
    await sams.call('POST', '/sync/share', { token: samToken, email: 'ali@example.com', name: 'Ali' });
    await sams.run();
    drive.pick('ali@example.com', fileId);
    expect((await alis.connect({ mode: 'join', fileId })).status).toBe(200);
    await alis.call('POST', '/tasks', { title: 'Water the plants' });
    await alis.run();
    await sams.run();

    // Sam moves first, with the setup script's code, and brings the household with them.
    expect((await sams.pair(adminCode(home))).json).toMatchObject({ target: { kind: 'server' }, bridge: { name: "Sam's Amble household", account: 'sam@example.com' } });
    expect(onServer(home)).toEqual(['Water the plants']);

    // Ali, still on Drive, adds something; Sam's next round carries it to the server, and notes the
    // server and its invite on the file.
    await alis.call('POST', '/tasks', { title: 'Book the vet' });
    await alis.run();
    const carried = (await sams.run()).json;
    expect(carried.error).toBeNull();
    // Sam's app hears that something came in, so it shows it.
    expect(carried.merged).toBeGreaterThan(0);
    expect(onServer(home)).toContain('Book the vet');
    const noted = drive.files().find((f) => f.id === fileId)!.properties;
    expect(noted[SERVER_PROPERTY]).toBe(HOME);
    expect(noted[JOIN_PROPERTY]).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    // Something new on the server reaches Ali through the file meanwhile.
    createTasks(home.db, { member: home.db.select().from(members).where(eq(members.email, 'sam@example.com')).get()!, via: 'claude' }, [{ title: 'Renew the passport' }]);
    home.sync.service.stamp();
    await sams.run();
    await alis.run();
    expect(await alis.titles()).toContain('Renew the passport');

    // Ali's phone sees where the household went, and moves with the invite, as Ali.
    const status = (await alis.call('GET', '/sync')).json;
    expect(status).toMatchObject({ householdServer: HOME, householdJoin: noted[JOIN_PROPERTY] });
    expect((await alis.pair(status.householdJoin)).json).toMatchObject({ target: { kind: 'server' }, account: { email: 'ali@example.com' } });
    expect(await alis.titles()).toEqual(['Book the vet', 'Renew the passport', 'Water the plants']);

    // Everyone's moved: Sam stops, and the invite comes off the file and stops working.
    expect((await sams.call('DELETE', '/sync/bridge', { token: samToken })).json.bridge).toBeNull();
    expect(drive.files().find((f) => f.id === fileId)!.properties[JOIN_PROPERTY]).toBeUndefined();
    expect((await phone(home).pair(status.householdJoin, 'Someone')).json.error).toMatch(/doesn't work/);
  });

  /** Sam's household on Drive, shared with Ali, whose phone is on it too. */
  async function onDrive(down?: (method: string, path: string) => boolean) {
    const home = server();
    const drive = createFakeDrive();
    const samToken = drive.user('sam@example.com', 'Sam Lee');
    const aliToken = drive.user('ali@example.com', 'Ali Kim');
    const sams = phone(home, drive, samToken, down);
    const alis = phone(home, drive, aliToken);
    await sams.call('POST', '/device/start', { name: 'Sam' });
    await sams.call('POST', '/tasks', { title: 'Fix the fence' });
    const fileId = (await sams.connect({ mode: 'create', name: 'Household' })).json.target.fileId as string;
    await sams.call('POST', '/sync/share', { token: samToken, email: 'ali@example.com', name: 'Ali' });
    await sams.run();
    drive.pick('ali@example.com', fileId);
    await alis.connect({ mode: 'join', fileId });
    await alis.run();
    await sams.run();
    const noted = () => drive.files().find((f) => f.id === fileId)!.properties;
    /** Another phone or tablet on the household file, whoever's it is. */
    const more = async (email: string, name: string, token = drive.user(email, name)) => {
      const d = phone(home, drive, token);
      if (!emails(sams.db).includes(email)) await sams.call('POST', '/sync/share', { token: samToken, email, name });
      await sams.run();
      drive.pick(email, fileId);
      expect((await d.connect({ mode: 'join', fileId })).status).toBe(200);
      await d.run();
      await sams.run();
      return d;
    };
    return { home, drive, samToken, sams, alis, noted, more };
  }
  /** Everyone's address, or that they have none of their own. */
  const emails = (db: Server['db']) => db.select({ email: members.email }).from(members).all().map((m) => (isDeviceEmail(m.email) ? 'none' : m.email)).sort();
  const remove = async (d: ReturnType<typeof phone>, email: string) => {
    const id = d.db.select().from(members).where(eq(members.email, email)).get()!.id;
    expect((await d.call('DELETE', `/members/${id}`)).status).toBe(204);
    expect((await d.run()).json.error).toBeNull();
  };

  it("keeps someone who's taken out meanwhile out of the server, and takes the Drive file from them", async () => {
    const { home, samToken, sams, alis, noted, more } = await onDrive();
    const kais = await more('kai@example.com', 'Kai Ito');
    await sams.pair(adminCode(home));
    await sams.run();
    await kais.run();
    const join = noted()[JOIN_PROPERTY]!;
    await remove(sams, 'kai@example.com');
    // Kai's phone still has the household's invite from the file, which has ended.
    expect((await kais.pair(join)).json.error).toMatch(/doesn't work/);
    // The household gets a new one for the others, which isn't for someone who's out.
    await sams.run();
    const next = noted()[JOIN_PROPERTY]!;
    expect(next).not.toBe(join);
    expect((await kais.pair(next)).json.error).toBe('Someone took you out of this household. To come back, ask an admin there for a code.');
    expect(emails(home.db)).toEqual(['ali@example.com', 'sam@example.com']);
    expect((await sams.call('POST', '/sync/unshare', { token: samToken, email: 'kai@example.com' })).status).toBe(200);
    expect((await kais.run()).json.error).toMatch(/isn't in this Google account any more/);
    await alis.run();
    expect((await alis.pair(next)).json).toMatchObject({ on: true, account: { email: 'ali@example.com' } });
    // With a code made for someone new, they're back once.
    expect((await kais.pair((await sams.code('someone')).code)).json).toMatchObject({ on: true });
    expect(home.db.select().from(members).all()).toHaveLength(3);
  });

  it("brings someone's other devices along when one of them becomes the person they are on the server", async () => {
    const { home, drive, sams, alis, more } = await onDrive();
    const tablet = await more('ali@example.com', 'Ali Kim', drive.user('ali@example.com', 'Ali Kim'));
    await sams.pair(adminCode(home));
    await sams.run();
    // Ali's laptop gets in as someone new, and lets Ali's phone in as the same person.
    const laptop = phone(home);
    expect((await laptop.pair((await sams.code('someone')).code, 'Ali')).json).toMatchObject({ on: true });
    expect((await alis.pair((await laptop.code('me')).code)).json).toMatchObject({ on: true });
    await tablet.call('POST', '/tasks', { title: 'Water the plants' });
    for (let i = 0; i < 3; i++) for (const d of [alis, sams, tablet, laptop]) expect((await d.run()).json.error).toBeNull();
    const ali = (await laptop.me()).id;
    for (const d of [alis, tablet]) expect((await d.me()).id).toBe(ali);
    for (const db of [home.db, sams.db, alis.db, tablet.db, laptop.db]) {
      expect(db.select().from(members).all()).toHaveLength(2);
      expect(onServer({ db } as Server)).toEqual(['Fix the fence', 'Water the plants']);
    }
    // Signed in to Google there, the tablet knows Ali's address, so Sam can take the file from them.
    expect(emails(sams.db)).toEqual(['ali@example.com', 'sam@example.com']);
    // It's quiet after that.
    for (const d of [alis, sams, tablet, laptop, sams]) expect((await d.run()).json).toMatchObject({ uploaded: false });
  });

  it('knows someone who goes from the server to their own copy and back, every time', async () => {
    const home = server();
    const drive = createFakeDrive();
    const sams = phone(home);
    await sams.call('POST', '/device/start', { name: 'Sam' });
    await sams.pair(adminCode(home));
    const laptop = phone(home);
    await laptop.pair((await sams.code('someone')).code, 'Ali');
    const ali = (await laptop.me()).id;
    // Ali's tablet has a copy of its own in Ali's Drive. The phone knows Ali from the server first.
    const token = drive.user('ali@example.com', 'Ali Kim');
    const tablet = phone(home, drive, token);
    await tablet.call('POST', '/device/start', { name: 'Ali' });
    const { group } = (await tablet.call('POST', '/groups', { name: 'Surprises', private: true })).json;
    await tablet.call('POST', '/tasks', { title: 'Cake for Sam', groupId: group.id });
    await tablet.connect({ mode: 'personal' });
    const alis = phone(home, drive, token);
    await alis.pair((await laptop.code('me')).code);
    await alis.call('DELETE', '/sync');
    await alis.connect({ mode: 'personal' });
    expect(await alis.titles()).toEqual(['Cake for Sam']);
    for (let i = 0; i < 3; i++) {
      expect((await alis.pair((await laptop.code('me')).code)).json, `there ${i}`).toMatchObject({ on: true, error: null });
      for (let n = 0; n < 2; n++) for (const d of [alis, laptop, sams]) expect((await d.run()).json.error).toBeNull();
      for (const db of [home.db, alis.db, laptop.db, sams.db]) expect(db.select({ name: members.name }).from(members).all().map((m) => m.name).sort(), `there ${i}`).toEqual(['Ali', 'Sam']);
      expect((await alis.me()).id).toBe(ali);
      expect(await alis.titles()).toEqual(['Cake for Sam']);
      await alis.call('DELETE', '/sync');
      expect((await alis.connect({ mode: 'personal' })).json, `back ${i}`).toMatchObject({ on: true, error: null });
      expect(await alis.me()).toMatchObject({ email: 'ali@example.com' });
      expect(await alis.titles()).toEqual(['Cake for Sam']);
    }
  });

  it("takes what an admin did on Drive from the admin's own device, though someone else's brought it first", async () => {
    const { home, samToken, sams, alis, noted, more } = await onDrive();
    await more('kai@example.com', 'Kai Ito');
    await alis.run();
    const tablet = await more('sam@example.com', 'Sam Lee', samToken);
    await sams.pair(adminCode(home));
    await sams.run();
    await alis.run();
    await alis.pair(noted()[JOIN_PROPERTY]!);
    // On a tablet that hasn't moved, Sam takes Kai out and adds Jo. Ali's phone hears of it first.
    await tablet.run();
    await remove(tablet, 'kai@example.com');
    await tablet.call('POST', '/sync/share', { token: samToken, email: 'jo@example.com', name: 'Jo Park' });
    await tablet.run();
    for (let i = 0; i < 2; i++) expect((await alis.run()).json.error).toBeNull();
    expect(emails(home.db)).toEqual(['ali@example.com', 'kai@example.com', 'none', 'sam@example.com']);
    for (let i = 0; i < 2; i++) for (const d of [sams, alis, tablet]) expect((await d.run()).json.error).toBeNull();
    for (const db of [home.db, sams.db, alis.db, tablet.db]) expect(emails(db)).toEqual(['ali@example.com', 'jo@example.com', 'sam@example.com']);
  });

  it('stays on Drive if the connection drops before the server answers, and moves with the same tap later', async () => {
    let off = true;
    const { home, sams, alis } = await onDrive((method, path) => off && method === 'GET' && path === '/sync/state');
    expect((await sams.pair(adminCode(home))).json.error).toMatch(/Couldn't reach home.example/);
    expect((await sams.call('GET', '/sync')).json).toMatchObject({ on: true, target: { kind: 'household' }, bridge: null });
    await sams.call('POST', '/tasks', { title: 'Still on Drive' });
    expect((await sams.run()).json.error).toBeNull();
    await alis.run();
    expect(await alis.titles()).toContain('Still on Drive');
    off = false;
    expect((await sams.pair(adminCode(home))).json).toMatchObject({ target: { kind: 'server' }, bridge: { name: 'Household' }, error: null });
    expect(onServer(home)).toEqual(['Fix the fence', 'Still on Drive']);
  });

  it("has moved, with the others still looked after, if it drops while sending what's here", async () => {
    let off = true;
    const { home, sams, alis, noted } = await onDrive((method, path) => off && (method === 'PUT' || path === '/sync/server/codes'));
    // It's in, and says what's wrong rather than that joining failed.
    expect((await sams.pair(adminCode(home))).json).toMatchObject({
      on: true,
      target: { kind: 'server' },
      bridge: { name: 'Household' },
      waiting: true,
      error: "Couldn't reach home.example. Check the address, and that this device can reach it.",
    });
    expect(onServer(home)).toEqual([]);
    off = false;
    // The next rounds send everything, and make the invite that wasn't made.
    expect((await sams.run()).json.error).toBeNull();
    expect(onServer(home)).toEqual(['Fix the fence']);
    expect((await sams.call('GET', '/sync')).json).toMatchObject({ waiting: false, error: null });
    expect(noted()[JOIN_PROPERTY]).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    await alis.call('POST', '/tasks', { title: 'Book the vet' });
    await alis.run();
    await sams.run();
    expect(onServer(home)).toEqual(['Book the vet', 'Fix the fence']);
  });

  it("tells an admin's other phone it needs a code of its own, however often it tries the household's invite", async () => {
    const { home, drive, samToken, sams, noted } = await onDrive();
    const tablet = phone(home, drive, samToken);
    await tablet.connect({ mode: 'join', fileId: drive.files()[0]!.id });
    await sams.pair(adminCode(home));
    await sams.run();
    await tablet.run();
    const join = noted()[JOIN_PROPERTY]!;
    // It isn't a wrong guess, so it doesn't lock the phone out of trying with the right code.
    for (let i = 0; i < 12; i++) expect(await tablet.pair(join)).toMatchObject({ status: 400, json: { error: expect.stringMatching(/needs a code made for you.*A code for me/) } });
    expect((await tablet.call('GET', '/sync')).json).toMatchObject({ target: { kind: 'household' } });
    expect((await tablet.pair((await sams.code('me')).code)).json).toMatchObject({ target: { kind: 'server' }, account: { email: 'sam@example.com' } });
    expect((await tablet.me()).role).toBe('admin');
  });
});

describe('files on their way to the server', () => {
  it("sends them again to a server that lost them, and doesn't let one it won't take hold up the rest", async () => {
    const home = server();
    let sent: string[] = [];
    const jos = phone(home, undefined, '', (method, path) => {
      if (path.startsWith('/sync/files/')) sent.push(`${method} ${path.split('/').at(-1)!.slice(0, 5)}`);
      return false;
    });
    await jos.call('POST', '/device/start', { name: 'Jo' });
    const { task } = (await jos.call('POST', '/tasks', { title: 'Fix the fence' })).json;
    await jos.pair(adminCode(home));
    const add = async (text: string) => {
      const kept = await jos.files.save(new Response(text).body, 1000);
      jos.db.insert(attachments).values({ taskId: task.id, sha256: kept.sha256, name: `${text}.txt`, mime: 'text/plain', size: kept.size }).run();
      return kept.sha256;
    };
    const first = await add('first');
    const second = await add('second');
    const get = jos.files.get;
    // This one's bytes went bad on the phone, so the server turns them down.
    jos.files.get = async (sha) => (sha === first ? { ...(await get(second))!, sha256: first } : get(sha));
    expect((await jos.run()).json.error).toBeNull();
    expect(await home.files.get(first)).toBeNull();
    expect(await home.files.get(second)).not.toBeNull();
    // Neither is asked about again while Amble stays open.
    sent = [];
    await jos.run();
    expect(sent).toEqual([]);

    // Set up again from its database, without the files.
    jos.files.get = get;
    await home.files.remove!(second);
    const right = Date.now;
    try {
      Date.now = () => right() + 25 * 60 * 60_000;
      await jos.run();
    } finally {
      Date.now = right;
    }
    for (const sha of [first, second]) expect(await home.files.get(sha)).not.toBeNull();
  });
});
