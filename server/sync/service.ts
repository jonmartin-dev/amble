// Keeping a copy of Amble in step with the household's other copies, through Google Drive or the
// household's own server. Through Drive, one file holds the state: in Amble's hidden folder in the
// person's own Drive when it's just them, or a shared "Amble household" file when it's a household.
// Each round downloads it if it changed, merges it in, and writes it back if this copy has changes
// it lacks. Two devices writing at once can overwrite each other; the next round of any device that
// has what went missing writes it again. A server (server/sync/hub.ts) answers the same two
// calls itself, merging what a device sends into its own copy, so nothing is ever overwritten. It
// also keeps the bytes of files on tasks, which Drive can't share: each device sends it the files
// added there, and fetches the rest when someone opens them.
import { and, eq } from 'drizzle-orm';
import type { AiEffort, AiProviderId } from '../../shared/ai.ts';
import { isAllowedEndpointUrl } from '../../shared/links.ts';
import type { RemoteAi } from '../ai/client.ts';
import { isDeviceEmail } from '../auth/members.ts';
import type { Db } from '../db/open.ts';
import { attachments, groups, listItems, members, NEW_MEMBER, serverSettings, syncAliases, tasks, type Member } from '../db/schema.ts';
import type { FileStore, StoredFile } from '../domain/files.ts';
import { latestReading, pullBack, startCapture, stamp, stopCapture } from './capture.ts';
import { createDrive, DriveAuthError, DriveError, HOUSEHOLD_MIME, pack, unpack, type Drive, type DriveFile } from './drive.ts';
import { Clock, MAX_FUTURE_SKEW_MS, newSite } from './hlc.ts';
import { aliasesOf, exportState, foldedInto, keepPrivate, mergeState, missingAny, missingMine, NewerSchema, TOMBSTONE_RETENTION_DAYS, type SyncState } from './state.ts';

export const PERSONAL_FILE = 'almanac.state';
/** What a second hidden copy is called once everything in it is in the first (settle, below). */
const FOLDED_FILE = 'almanac.state.folded';
export const HOUSEHOLD_PROPERTY = { key: 'almanac', value: 'household' };
/**
 * The household file's note of the household's own server, when one syncs with it: devices still
 * syncing through Drive offer to move to the server, which shares files too. A public property, so
 * a server and a phone built with different Google clients both see it.
 */
export const SERVER_PROPERTY = 'ambleServer';
/**
 * While a household moves from Drive to its own server: an invite (server/auth/pairing.ts) the first
 * phone to move puts on the household file, so everyone else moves with a tap and no code. Only
 * people the file is shared with can read it, and it runs out.
 */
export const JOIN_PROPERTY = 'ambleJoin';
const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a phone that moved keeps the household's Drive file in step, for anyone who hasn't moved yet. */
const BRIDGE_MS = 30 * DAY_MS;
/** How often a device asks its server which files it needs, in case it was set up again without them. */
const FILES_AGAIN_MS = DAY_MS;

export interface SyncTarget {
  kind: 'personal' | 'household' | 'server';
  /** The Drive file, for personal and household. */
  fileId: string;
  name: string;
  /** Who made the household file, and so can share it. */
  owner: string | null;
  /** The server's address, for server: like https://amble.example.com or http://192.168.1.20:18085. */
  url?: string;
}

interface Settings {
  site: string;
  target: SyncTarget | null;
  account: { email: string; name: string | null } | null;
  /** The file's checksum as this copy last merged or wrote it. */
  md5: string | null;
  /** Each device's latest change in that version, to tell if ours made it in. */
  sites: Record<string, string>;
  /** This copy still has to send everything it has, since what was here before it recorded changes has no time to go by. */
  unsent?: boolean;
  syncedAt: number | null;
  error: string | null;
  /** How far ahead this device's date was when it last couldn't sync for that. */
  dateOff?: number | null;
  /** This device's sign-in to the household's server, when it syncs with one. */
  serverToken?: string | null;
  /** The server's AI model, which this device uses if it has none of its own. */
  serverAi?: { provider: AiProviderId; model: string; effort: AiEffort } | null;
  /** The household's own server, as the household file says, for a device syncing through Drive. */
  householdServer?: string | null;
  /** The invite to that server the household file carries, for moving there without a code. */
  householdJoin?: string | null;
  /**
   * A device that moved from Drive to the household's server keeps the Drive file in step with it a
   * while, so whoever is still on Drive sees the same things until they move too. The file's own
   * checksum and sites, apart from the server's.
   */
  bridge?: Bridge | null;
  /**
   * Where it synced before someone stopped it. Changes made since are still recorded, so starting
   * again there keeps them instead of taking the older things that place has.
   */
  left?: string | null;
}

/** What the household's server answers when it lets a device in. */
interface Joined {
  token: string;
  member: { id?: string; email: string; name: string };
  name?: string;
  error?: string;
}

interface Bridge {
  target: SyncTarget;
  account: Settings['account'];
  md5: string | null;
  sites: Record<string, string>;
  /** The household's invite to the server, put on the file for the others: null when this person can't make one, missing until the server's been asked. */
  code?: string | null;
  /** Who was in the household when that was last looked at. */
  people?: string[];
  until: number;
  syncedAt: number | null;
  error: string | null;
}

export interface SyncStatus {
  on: boolean;
  target: SyncTarget | null;
  account: Settings['account'];
  syncedAt: string | null;
  error: string | null;
  /** Changes here that the Drive file doesn't have yet. */
  waiting: boolean;
  /** The household's own server, when this device syncs through Drive and the household also has one. */
  householdServer: string | null;
  /** The invite to it the household file carries, so moving there needs no code. */
  householdJoin: string | null;
  /** The Drive file this device keeps in step with the server, for whoever hasn't moved yet. */
  bridge: { name: string; owner: string | null; account: string | null; syncedAt: string | null; error: string | null } | null;
}

export class SyncSetupError extends Error {
  /** What the household's server answered with, when it was the one to say no. */
  status?: number;
}

/** The household's server needs a name for someone new before it lets this device in. */
export class NeedsNameError extends SyncSetupError {}

/** The household's server turned this device's sign-in down (it signed out there, or was removed). */
export class ServerAuthError extends Error {}

/** Someone in the household took this device's person out of it. */
class TakenOut extends Error {}

/** An address someone typed, as Amble keeps it: no trailing slash, and https unless they said http on a local network. */
export function serverAddress(input: string): string {
  const raw = input.trim().replace(/\/+$/, '');
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new SyncSetupError("That doesn't look like an address. It's like https://amble.example.com.");
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new SyncSetupError('The address starts with https:// or http://.');
  if (!isAllowedEndpointUrl(url.href)) throw new SyncSetupError('Use https:// for addresses outside your home network.');
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/**
 * What a device does once it knows whose Google account it's syncing with (see server/local.ts).
 * Asked before what's there comes in; the answer is run after, with what came.
 */
export type Adopt = () => (account: { email: string; name: string | null }, remote: SyncState | null) => void;

/** What tells one place to sync with from another: the server's address, or the Drive file. */
const placeOf = (target: SyncTarget) => target.url ?? target.fileId;

const KEY = 'sync';

/** The settings of a copy that syncs with nothing. */
const STOPPED = {
  target: null,
  account: null,
  md5: null,
  sites: {},
  unsent: false,
  syncedAt: null,
  error: null,
  serverToken: null,
  serverAi: null,
  householdServer: null,
  householdJoin: null,
  bridge: null,
  left: null,
} satisfies Partial<Settings>;

/** Whether this copy keeps in step with the household's other copies, so they get its changes. */
export function syncsThroughDrive(db: Db) {
  const settings = db.select().from(serverSettings).where(eq(serverSettings.key, KEY)).get()?.value as Settings | undefined;
  return Boolean(settings?.target);
}

export function createSyncService({
  db,
  schema,
  fetchImpl = fetch,
  adopt,
  person,
  hub = false,
  serverUrl,
  files,
}: {
  db: Db;
  schema: string;
  fetchImpl?: typeof fetch;
  adopt?: Adopt;
  /** Whose device this is: their id, while they have a row here. */
  person?: () => string | null;
  /** This device's own file store, whose files go to the household's server when it syncs with one. */
  files?: FileStore;
  /** This copy is a server that devices sync with directly, so it records changes whether or not it also syncs through Drive. */
  hub?: boolean;
  /** That server's address, which it notes on the household file it syncs with. */
  serverUrl?: string;
}) {
  const read = (): Settings | null => (db.select().from(serverSettings).where(eq(serverSettings.key, KEY)).get()?.value as Settings | undefined) ?? null;
  const write = (s: Settings) =>
    db.insert(serverSettings).values({ key: KEY, value: s }).onConflictDoUpdate({ target: serverSettings.key, set: { value: s } }).run();

  // The site is kept even while sync is off, so a device keeps its identity if it comes back.
  let settings = read();
  const site = settings?.site ?? newSite();
  const clock = new Clock(site);
  // A device goes on from its own latest change even if its date says that's days away, so what it
  // changes now counts as later (checkDate puts far-ahead times right). A server has no one to ask
  // for the right date, and what it sends has to be taken, so it goes by its own.
  if (hub) clock.see(latestReading(db));
  else clock.after(latestReading(db));
  // Set up again on every start, so the triggers follow any columns a migration added.
  const recording = () => hub || settings?.target != null || settings?.left != null;
  if (recording()) startCapture(db);

  /** Records changes from here on, for syncing with `place`. What was recorded for another place it was stopped from means nothing there. */
  const record = (place: string | null) => {
    if (!hub && !settings?.target && settings?.left !== place) stopCapture(db);
    startCapture(db);
  };

  const save = (patch: Partial<Settings>) => {
    settings = { site, target: null, account: null, md5: null, sites: {}, syncedAt: null, error: null, ...settings, ...patch };
    write(settings);
  };

  // How far this device's date is ahead of the right one (behind, below zero), as Google's or the
  // server's last answer had it. Null when an answer didn't say, as from a server older than this.
  let dateOff: number | null = null;
  const ask: typeof fetch = async (input, init) => {
    dateOff = null;
    const res = await fetchImpl(input, init);
    const theirs = Date.parse(res.headers.get('date') ?? '');
    dateOff = Number.isNaN(theirs) ? null : Date.now() - theirs;
    return res;
  };

  /**
   * Nothing syncs while this device's date is more than a day off, since the date is what says which
   * change is the later one. Changes made while it was ahead get their right times: straight away by
   * Google's clock, and by a server's once the two agree, as it could be the server's that's wrong.
   * Called after the first answer of a round, before anything comes in or goes out.
   */
  function checkDate(by: 'Google' | 'server') {
    if (dateOff == null) return;
    const wrong = Math.abs(dateOff) > MAX_FUTURE_SKEW_MS;
    if ((!wrong || by === 'Google') && recording()) {
      const ahead = wrong ? dateOff : (settings?.dateOff ?? 0);
      const seen = [...Object.values(settings?.sites ?? {}), ...Object.values(settings?.bridge?.sites ?? {})];
      if (pullBack(db, clock, Date.now() - dateOff, Math.max(0, ahead), seen)) save({ unsent: true, ...(settings?.bridge && { bridge: { ...settings.bridge, sites: {} } }) });
    }
    if (settings && (settings.dateOff ?? null) !== (wrong ? dateOff : null)) save({ dateOff: wrong ? dateOff : null });
    if (wrong) {
      throw new SyncSetupError(
        by === 'Google'
          ? "This device's date is wrong, so it can't sync. Set the right date and it carries on by itself."
          : "This device and your server have different dates, so they can't sync. Set the right date on the one that's wrong.",
      );
    }
  }

  /**
   * What to go by when this device was away from a copy longer than removals are kept (`gone` in
   * mergeState): how far it had seen of it. Undefined for one it kept up with, or still has to send everything to.
   */
  const longGone = () =>
    settings?.syncedAt && !settings.unsent && Date.now() - settings.syncedAt > (TOMBSTONE_RETENTION_DAYS - 1) * DAY_MS ? settings.sites : undefined;
  /** Whether this copy last synced with a place, stopped since or not, so it carries on from where it left off. */
  const wasOn = (place: string) => (settings?.target ? placeOf(settings.target) : settings?.left) === place;

  const mine = () => {
    const id = person?.();
    return id ? db.select().from(members).where(eq(members.id, id)).get() : undefined;
  };
  const pkOf = (id: string) => JSON.stringify([id]);

  /**
   * Merges another copy in. Where this device's person was taken out there, as themself or as the row
   * they were folded into, and is there again as another (`as`), what's theirs here goes to that one
   * instead of going with the old one.
   */
  function merge(remote: SyncState, gone?: Record<string, string>, me?: Member, as?: string) {
    const pk = me && pkOf(me.id);
    if (!pk || isThere(remote, pk)) return mergeState(db, clock, remote, schema, { gone });
    const aliases = (remote.aliases ?? []).filter(([tbl, from]) => tbl !== 'members' || from !== pk);
    const known = aliases.length < (remote.aliases?.length ?? 0) || remote.tables.members?.dead.some(([p]) => p === pk);
    if (as && as !== pk && known) {
      aliases.push(['members', pk, as]);
      keepPrivate(db, me.id);
    }
    return mergeState(db, clock, { ...remote, aliases }, schema, { gone });
  }

  /**
   * Joining somewhere, whoever it has is themself there, even if their row was folded into another
   * where this copy was before. Someone removed there, with no row to fold into, is still removed.
   */
  function theirPeople(remote: SyncState) {
    for (const [pk] of remote.tables.members?.rows ?? []) {
      const folded = db.delete(syncAliases).where(and(eq(syncAliases.tbl, 'members'), eq(syncAliases.fromPk, pk))).run();
      if (folded.changes) db.$client.prepare(`DELETE FROM sync_tombstones WHERE tbl = 'members' AND pk = ?`).run(pk);
    }
  }

  /** Whether another copy has someone, as themself or as the row they were folded into. */
  const isThere = (remote: SyncState, pk: string) => remote.tables.members?.rows.some(([p]) => p === foldedInto(remote.aliases, 'members', pk)) ?? false;

  /** The row a household has for someone by their email or the account they sync with, other than the one they have here. */
  function rowFor(remote: SyncState, me: Member, account = settings?.account) {
    const people = remote.tables.members;
    const emailAt = people?.cols.indexOf('email') ?? -1;
    const row = people?.rows.find(([pk, values]) => pk !== pkOf(me.id) && [me.email, account?.email].includes(values[emailAt] as string));
    return row && { pk: row[0], email: String(row[1][emailAt]) };
  }

  /**
   * Whether a household removed someone for good: neither their row nor one it was folded into is there.
   * `addedAt` is when they were last added, as far as this device knows.
   */
  function takenOut(remote: SyncState, me: Member, longAgo: boolean, addedAt?: string | null) {
    const people = remote.tables.members;
    if (!people || isThere(remote, pkOf(me.id))) return false;
    const pk = foldedInto(remote.aliases, 'members', pkOf(me.id));
    const removed = people.dead.find(([p]) => p === pk)?.[1];
    return removed == null ? longAgo : removed > (addedAt ?? '');
  }

  /**
   * What a new file starts with: everything here, as this account's already, for another device that
   * finds it before the first round. With no times, so if this one never hears the file was made,
   * what changes here before it finds it still counts as later.
   */
  function startingState(email: string) {
    const state = exportState(db, clock, schema);
    state.sites = {};
    for (const t of Object.values(state.tables)) {
      t.dead = [];
      for (const [, , hlcs] of t.rows) hlcs.fill('');
    }
    const me = mine();
    const people = state.tables.members;
    const row = me && isDeviceEmail(me.email) && people?.rows.find(([pk]) => pk === pkOf(me.id));
    if (row) row[1][people!.cols.indexOf('email')] = email;
    return state;
  }

  const addedAt = (me: Member) =>
    (db.$client.prepare(`SELECT hlc FROM sync_cells WHERE tbl = 'members' AND pk = ? AND col = 'id'`).get(pkOf(me.id)) as { hlc: string | null } | undefined)?.hlc;

  // How many rows a round has changed here so far, for the app to refresh by, even if the rest of the round fails.
  let merged = 0;

  /**
   * Takes in the state of the copy this device syncs with. Throws TakenOut, leaving things here as
   * they are, if the household there took this device's person out.
   */
  function takeIn(remote: SyncState, gone?: Record<string, string>) {
    const me = mine();
    const again = me && rowFor(remote, me);
    if (me && !again && takenOut(remote, me, gone != null, addedAt(me))) throw new TakenOut();
    const { changed } = merge(remote, gone, me, again?.pk);
    merged += changed;
    if (me && !person!()) {
      // Their row here went into another of theirs, which this device is now.
      const [id] = JSON.parse(foldedInto(aliasesOf(db), 'members', pkOf(me.id))) as string[];
      const now = db.select().from(members).where(eq(members.id, id!)).get();
      if (now) adopt?.()({ email: now.email, name: now.name }, null);
      // On Drive they're known by the account, which a row a server made for them doesn't have.
      if (settings?.account && settings.target?.kind !== 'server') adopt?.()(settings.account, null);
    }
    return changed;
  }

  let running: Promise<unknown> = Promise.resolve();
  /** One round at a time; a second caller waits for the first. */
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = running.then(fn, fn);
    running = result.catch(() => {});
    return result;
  }

  /** The file synced with, as it is now. Google calls one that's deleted and one that's no longer shared both "not found", so this says what that means here. */
  async function lookUp(drive: Drive, target: SyncTarget): Promise<DriveFile> {
    try {
      return await drive.meta(target.fileId);
    } catch (err) {
      if (!(err instanceof DriveError) || err.status !== 404) throw err;
      throw new SyncSetupError(
        target.kind === 'personal'
          ? "Amble's copy is gone from this Google Drive. Stop syncing and start again to make a new one from this device."
          : `“${target.name}” isn't in this Google account any more: it was deleted, or whoever made it stopped sharing it. Everything here stays on this device.`,
      );
    }
  }

  async function fetchState(drive: Drive, file: DriveFile): Promise<SyncState> {
    return unpack<SyncState>(await drive.download(file.id));
  }

  // ---- the household's own server ------------------------------------------------------------

  async function serverCall(url: string, token: string, path: string, init: RequestInit = {}, timeoutMs = 30_000) {
    let res: Response;
    try {
      res = await ask(`${url}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${token}`, ...init.headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new SyncSetupError(`Couldn't reach ${new URL(url).host}. Check the address, and that this device can reach it.`);
    }
    if (res.status === 401) throw new ServerAuthError('Signed out.');
    if (!res.ok && res.status !== 304) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      throw Object.assign(new SyncSetupError(body?.error ?? `Your server answered ${res.status}.`), { status: res.status });
    }
    // Every answer says which AI model the server has, if any.
    const model = res.headers.get('amble-ai');
    if (model != null) {
      let serverAi: Settings['serverAi'] = null;
      try {
        serverAi = model ? (JSON.parse(decodeURIComponent(model)) as Settings['serverAi']) : null;
      } catch {
        // Something else answered; leave it out.
      }
      if (JSON.stringify(serverAi) !== JSON.stringify(settings?.serverAi ?? null)) save({ serverAi });
    }
    return res;
  }

  /** Sends this copy's state; the server merges it in and answers with the whole household, which comes in here too. */
  async function sendToServer(url: string, token: string) {
    const state = exportState(db, clock, schema);
    const res = await serverCall(url, token, '/sync/state', { method: 'PUT', headers: { 'content-type': 'application/gzip' }, body: (await pack(state)) as BodyInit });
    const back = await unpack<SyncState>(new Uint8Array(await res.arrayBuffer()));
    takeIn(back);
    // What it didn't take (an admin's to change, say) it has still heard, so that doesn't go again every round.
    const sites = { ...back.sites };
    for (const [s, hlc] of Object.entries(state.sites)) if (hlc > (sites[s] ?? '')) sites[s] = hlc;
    save({ md5: res.headers.get('etag'), sites, unsent: false });
  }

  /** Asked before a code is used, since that works once. */
  async function sameDate(url: string) {
    await ask(`${url}/sync/hello`, { signal: AbortSignal.timeout(8000) }).catch(() => null);
    checkDate('server');
  }

  /** What the server has, or null if that's still the version this copy has. */
  async function serverState(url: string, token: string, known?: string | null) {
    const res = await serverCall(url, token, '/sync/state', { headers: known ? { 'if-none-match': known } : {} });
    checkDate('server');
    if (res.status === 304) return null;
    return { remote: await unpack<SyncState>(new Uint8Array(await res.arrayBuffer())), etag: res.headers.get('etag') };
  }

  /**
   * Joins the household's server once it let this device in: what it has comes in first, then this
   * copy's own. That and noting where it came from (`from`, for one coming from Drive) are one step
   * once the server's answer is here, so losing the connection leaves it either where it was or
   * moved, with the others still looked after.
   */
  async function joinServer(url: string, body: Joined, from: Pick<Bridge, 'target' | 'account' | 'md5' | 'sites'> | null = null) {
    const account = { email: body.member.email.toLowerCase(), name: body.member.name };
    const { remote, etag } = (await serverState(url, body.token))!;
    const back = wasOn(url);
    record(url);
    theirPeople(remote);
    const finish = adopt?.();
    merge(remote, back ? longGone() : undefined, mine(), body.member.id && pkOf(body.member.id));
    finish?.(account, remote);
    const target: SyncTarget = { kind: 'server', fileId: '', name: body.name || new URL(url).host, owner: null, url };
    sentFiles.clear();
    save({
      target,
      account,
      serverToken: body.token,
      error: null,
      householdServer: null,
      householdJoin: null,
      left: null,
      md5: etag,
      sites: remote.sites,
      unsent: true,
      ...(!back && { syncedAt: null }),
      ...(from && { bridge: { ...from, until: Date.now() + BRIDGE_MS, syncedAt: null, error: null } }),
    });
    await firstRound(() => serverRound(target));
  }

  /** The round right after joining somewhere. It's joined by now, so trouble here is for the next round to get past, like any other. */
  const firstRound = (round: () => Promise<unknown>) => round().catch((err: unknown) => void failed(err));

  async function serverRound(target: SyncTarget) {
    const token = settings?.serverToken;
    if (!target.url || !token) throw new ServerAuthError('No sign-in.');
    const news = await serverState(target.url, token, settings?.md5);
    if (news) {
      takeIn(news.remote, longGone());
      save({ md5: news.etag, sites: news.remote.sites });
    }
    let uploaded = false;
    // Carrying changes from a Drive file too, it sends what it took in from there as well as its own.
    const missing = settings?.bridge ? missingAny : missingMine;
    if (settings?.unsent || missing(db, clock, { v: 1, schema, sites: settings?.sites ?? {}, tables: {} })) {
      await sendToServer(target.url, token);
      uploaded = true;
    }
    save({ syncedAt: Date.now(), error: null });
    // After the household, so the server knows the files these bytes belong to. A file that doesn't
    // make it waits for the next round; the rest of sync doesn't wait on it.
    await sendFiles(target.url, token).catch((err: unknown) => console.warn("Files didn't reach the server:", err));
    return uploaded;
  }

  /** Every file's bytes the household's files point at, by SHA-256: the files and their previews. */
  function filesInUse() {
    const used = new Set<string>();
    for (const a of db.select({ sha: attachments.sha256, preview: attachments.previewSha256 }).from(attachments).all()) {
      used.add(a.sha);
      if (a.preview) used.add(a.preview);
    }
    return used;
  }

  // Files here (by SHA-256) the server has, or won't take, so they aren't asked about every round.
  // Forgotten each time Amble opens and once a day, so a server set up again gets them.
  const sentFiles = new Set<string>();
  let filesAskedAt = 0;

  /** Sends the server the files kept on this device that it doesn't have yet. */
  async function sendFiles(url: string, token: string) {
    if (!files) return;
    if (Date.now() - filesAskedAt > FILES_AGAIN_MS) sentFiles.clear();
    const have: string[] = [];
    for (const sha of filesInUse()) if (!sentFiles.has(sha) && (await files.get(sha))) have.push(sha);
    if (!have.length) return;
    const res = await serverCall(url, token, '/sync/files/check', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ have }) });
    const { need, stored } = (await res.json()) as { need: string[]; stored: string[] };
    if (!sentFiles.size) filesAskedAt = Date.now();
    for (const sha of stored) sentFiles.add(sha);
    for (const sha of need) {
      const file = await files.get(sha);
      if (!file) continue;
      try {
        // Up to 25 MB, so a slow connection gets longer than the usual half a minute.
        await serverCall(url, token, `/sync/files/${sha}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: (await file.bytes()) as BodyInit }, 5 * 60_000);
      } catch (err) {
        // One the server turns down (too big for it, say) doesn't hold up the rest. Anything else is
        // the connection or the server itself, and the next round's to try.
        const status = err instanceof SyncSetupError ? (err.status ?? 0) : 0;
        if (status < 400 || status >= 500) throw err;
        console.warn("The server didn't take a file:", err);
      }
      sentFiles.add(sha);
    }
  }

  async function upload(drive: Drive, target: SyncTarget) {
    const state = exportState(db, clock, schema);
    const file = await drive.update(target.fileId, await pack(state));
    save({ md5: file.md5Checksum ?? null, sites: state.sites, unsent: false });
  }

  // Whether this device made sure, since Amble opened, that the hidden copy it's on is the only one.
  let settled = false;

  /**
   * Two devices that start syncing at the same moment each make a hidden copy, seeing no other yet.
   * They settle on the older one: a device takes in every copy there is, moves to that one and sends
   * it all there. Returns the others, to be named as done with once it has.
   */
  async function settle(drive: Drive, account: NonNullable<Settings['account']>): Promise<DriveFile[]> {
    const [keep, ...others] = (await drive.find(`name = '${PERSONAL_FILE}'`, true)).sort((a, b) => (a.createdTime ?? '').localeCompare(b.createdTime ?? '') || a.id.localeCompare(b.id));
    if (!keep || (!others.length && keep.id === settings?.target?.fileId)) return [];
    const finish = adopt?.();
    for (const other of others) merged += mergeState(db, clock, await fetchState(drive, other), schema).changed;
    const remote = await fetchState(drive, keep);
    merged += mergeState(db, clock, remote, schema).changed;
    finish?.(account, remote);
    save({ target: { ...settings!.target!, fileId: keep.id, name: keep.name }, md5: keep.md5Checksum ?? null, sites: remote.sites, unsent: true });
    return others;
  }

  /** One round with the file: take in what changed there, then send what it lacks. */
  async function round(drive: Drive, on: SyncTarget) {
    let target = on;
    let file = await lookUp(drive, target);
    checkDate('Google');
    let others: DriveFile[] = [];
    if (target.kind === 'personal' && settings?.account && (!settled || file.name === FOLDED_FILE)) {
      others = await settle(drive, settings.account);
      target = settings.target ?? target;
      if (target.fileId !== file.id) file = await lookUp(drive, target);
    }
    if (file.trashed) throw new SyncSetupError(`"${file.name}" is in the trash in Google Drive. Take it out, or stop syncing and start again.`);
    // Someone renamed the file in Drive: the Sync page says what it's called now.
    if (file.name && file.name !== target.name) save({ target: { ...target, name: file.name } });
    if (target.kind === 'household') {
      // A server notes itself on the file; a device notes which server the household has.
      if (hub && serverUrl && file.properties?.[SERVER_PROPERTY] !== serverUrl) {
        await drive.setProperties(target.fileId, { [SERVER_PROPERTY]: serverUrl }).catch((err: unknown) => console.warn("Couldn't note this server on the household file:", err));
      } else if (!hub) {
        const noted = file.properties?.[SERVER_PROPERTY] ?? null;
        const join = file.properties?.[JOIN_PROPERTY] ?? null;
        if (noted !== (settings?.householdServer ?? null) || join !== (settings?.householdJoin ?? null)) save({ householdServer: noted, householdJoin: join });
      }
    }
    if (file.md5Checksum !== settings?.md5) {
      const remote = await fetchState(drive, file);
      takeIn(remote, longGone());
      save({ md5: file.md5Checksum ?? null, sites: remote.sites });
    }
    let uploaded = false;
    // Anyone's changes, not just its own: when a device writes over the file without some, whoever
    // has them puts them back, since the device that made them may not open Amble again for weeks.
    if (settings?.unsent || missingAny(db, clock, { v: 1, schema, sites: settings?.sites ?? {}, tables: {} })) {
      await upload(drive, target);
      uploaded = true;
    }
    for (const other of others) await drive.rename(other.id, FOLDED_FILE);
    settled = true;
    save({ syncedAt: Date.now(), error: null });
    return uploaded;
  }

  /**
   * For a device that moved to the server from Drive: one round with the Drive file it came from.
   * What's new there comes in (and goes on to the server next round); what the file lacks goes out.
   * The file says where the household went, and carries the invite for the others to follow.
   */
  async function bridgeRound(drive: Drive, url: string) {
    let b = settings?.bridge;
    if (!b) return 0;
    if (b.until < Date.now()) {
      save({ bridge: null });
      return 0;
    }
    // Taking someone out ends the invite on the server, since they may still have it, so then it takes a new one.
    const people = db.select({ id: members.id }).from(members).all().map((m) => m.id);
    if (b.code === undefined || (b.code && b.people?.some((id) => !people.includes(id)))) b = { ...b, code: await householdCode(url) };
    save({ bridge: (b = { ...b, people }) });
    const file = await lookUp(drive, b.target);
    checkDate('Google');
    if (file.trashed) {
      save({ bridge: null });
      return 0;
    }
    const code = b.code ?? null;
    const wanted = { [SERVER_PROPERTY]: url, [JOIN_PROPERTY]: code };
    if (file.properties?.[SERVER_PROPERTY] !== url || (file.properties?.[JOIN_PROPERTY] ?? null) !== code) {
      await drive.setProperties(b.target.fileId, wanted).catch((err: unknown) => console.warn("Couldn't note the server on the household file:", err));
    }
    let news = 0;
    let { md5, sites } = b;
    if (file.md5Checksum !== b.md5) {
      const remote = await fetchState(drive, file);
      news = takeIn(remote);
      md5 = file.md5Checksum ?? null;
      sites = remote.sites;
    }
    // What came from the server goes on to the file, not just this device's own.
    if (missingAny(db, clock, { v: 1, schema, sites, tables: {} })) {
      const state = exportState(db, clock, schema);
      md5 = (await drive.update(b.target.fileId, await pack(state))).md5Checksum ?? null;
      sites = state.sites;
    }
    // What came in goes on to the server even if it has heard of it all: from someone else's device it
    // leaves out what only an admin may change, so an admin's has to bring that again.
    save({ bridge: { ...b, md5, sites, syncedAt: Date.now(), error: null }, ...(news > 0 && { unsent: true }) });
    return news;
  }

  /** An invite for the rest of the household, or null if this person can't make one, and they each need a code. Undefined when the server couldn't be asked. */
  async function householdCode(url: string): Promise<string | null | undefined> {
    try {
      const res = await serverCall(url, settings?.serverToken ?? '', '/sync/server/codes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ for: 'household' }) });
      return ((await res.json()) as { code: string }).code;
    } catch (err) {
      return err instanceof SyncSetupError && err.status === 403 ? null : undefined;
    }
  }

  const failed = (err: unknown) => {
    const message =
      err instanceof DriveAuthError
        ? 'Google needs you to sign in again.'
        : err instanceof ServerAuthError
          ? 'Your server needs you to sign in again.'
        : err instanceof NewerSchema
          ? 'Another device has a newer Amble. Update this one to keep syncing.'
          : err instanceof SyncSetupError || err instanceof DriveError
            ? err.message
            : "Couldn't reach Google Drive.";
    if (settings?.target) save({ error: message });
    return message;
  };

  const service = {
    site,
    clock,

    /** Gives this copy's waiting changes their time; call it after every request that writes. */
    stamp() {
      if (recording()) stamp(db, clock);
    },

    status(): SyncStatus {
      const on = settings?.target != null;
      return {
        on,
        target: settings?.target ?? null,
        account: settings?.account ?? null,
        syncedAt: on && settings?.syncedAt ? new Date(settings.syncedAt).toISOString() : null,
        error: settings?.error ?? null,
        waiting: on && (settings?.unsent || missingMine(db, clock, { v: 1, schema, sites: settings?.sites ?? {}, tables: {} })),
        householdServer: settings?.target?.kind === 'household' ? (settings.householdServer ?? null) : null,
        householdJoin: settings?.target?.kind === 'household' ? (settings.householdJoin ?? null) : null,
        bridge:
          settings?.target?.kind === 'server' && settings.bridge
            ? {
                name: settings.bridge.target.name,
                owner: settings.bridge.target.owner,
                account: settings.bridge.account?.email ?? null,
                syncedAt: settings.bridge.syncedAt ? new Date(settings.bridge.syncedAt).toISOString() : null,
                error: settings.bridge.error,
              }
            : null,
      };
    },

    /**
     * Starts syncing with a Google account: its own hidden copy ("personal"), a new household file
     * this account makes ("create"), or a household file someone shared that they picked ("join").
     * Whatever's already in the file comes in first, then this copy's own data goes out. Everything
     * here changes in one step once Google's answers are in, so losing the connection before that
     * leaves this copy as it was.
     */
    connect(token: string, how: { mode: 'personal' } | { mode: 'create'; name: string } | { mode: 'join'; fileId: string }) {
      return serial(async () => {
        const drive = createDrive(token, ask);
        const { user } = await drive.about();
        checkDate('Google');
        if (!user.emailAddress) throw new SyncSetupError("Google didn't say which account this is.");
        const account = { email: user.emailAddress.toLowerCase(), name: user.displayName ?? null };

        let file: DriveFile | undefined;
        let kind: SyncTarget['kind'] = 'personal';
        if (how.mode === 'personal') {
          [file] = await drive.find(`name = '${PERSONAL_FILE}'`, true);
        } else if (how.mode === 'join') {
          kind = 'household';
          file = await drive.meta(how.fileId).catch(() => undefined);
          if (!file || file.appProperties?.[HOUSEHOLD_PROPERTY.key] !== HOUSEHOLD_PROPERTY.value) {
            throw new SyncSetupError("That isn't an Amble household file. Pick the one shared with you, named like “Amble household”.");
          }
          if (file.capabilities?.canEdit === false) throw new SyncSetupError('That household file is shared with you to view only. Ask whoever shared it to let you edit.');
        } else kind = 'household';

        const remote = file ? await fetchState(drive, file) : null;
        if (!file) {
          const state = await pack(startingState(account.email));
          file =
            how.mode === 'personal'
              ? await drive.create({ name: PERSONAL_FILE, parents: ['appDataFolder'] }, state)
              : await drive.create(
                  {
                    name: how.mode === 'create' ? how.name : 'Amble household',
                    mimeType: HOUSEHOLD_MIME,
                    appProperties: { [HOUSEHOLD_PROPERTY.key]: HOUSEHOLD_PROPERTY.value },
                    description: "Amble keeps your household's tasks and lists in step through this file. Leave it here; Amble reads and writes it.",
                  },
                  state,
                );
        }
        const back = wasOn(file.id);
        const gone = back ? longGone() : undefined;
        const me = mine();
        const again = remote && me && rowFor(remote, me, account);
        // When someone was added somewhere else says nothing about here.
        if (remote && me && !again && takenOut(remote, me, gone != null, back ? addedAt(me) : null)) {
          throw new SyncSetupError('Someone took you out of this household. Ask them to add you again, then join it.');
        }
        record(file.id);
        const finish = adopt?.();
        if (remote) {
          theirPeople(remote);
          merge(remote, gone, me, again?.pk);
        }
        finish?.(account, remote);
        const target: SyncTarget = { kind, fileId: file.id, name: file.name, owner: file.owners?.[0]?.emailAddress?.toLowerCase() ?? null };
        save({ target, account, md5: file.md5Checksum ?? null, sites: remote?.sites ?? {}, unsent: true, error: null, left: null, ...(!back && { syncedAt: null }) });
        settled = false;
        await firstRound(() => round(drive, target));
        return service.status();
      }).catch((err) => {
        if (err instanceof SyncSetupError) throw err;
        throw new SyncSetupError(failed(err));
      });
    },

    /**
     * Starts syncing with the household's own server, once someone signed in there and the server
     * sent this device back with a code. What the server has comes in first, then this copy's own.
     */
    connectServer(how: { url: string; code: string; verifier: string; redirectUri: string }) {
      return serial(async () => {
        const url = serverAddress(how.url);
        await sameDate(url);
        let res: Response;
        try {
          res = await fetchImpl(`${url}/sync/token`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ code: how.code, code_verifier: how.verifier, redirect_uri: how.redirectUri }),
            signal: AbortSignal.timeout(30_000),
          });
        } catch {
          throw new SyncSetupError(`Couldn't reach ${new URL(url).host}. Check the address, and that this device can reach it.`);
        }
        const body = (await res.json().catch(() => null)) as Joined | null;
        if (!res.ok || !body?.token || !body.member) throw new SyncSetupError(body?.error ?? "Your server didn't let this device in. Try again.");
        await joinServer(url, body);
        return service.status();
      }).catch((err) => {
        if (err instanceof SyncSetupError) throw err;
        throw new SyncSetupError(failed(err));
      });
    },

    /**
     * Starts syncing with the household's own server with a code from a device that's already in
     * (server/auth/pairing.ts), as `person`, this device's own if it has one. A device coming from
     * Google Drive keeps the Drive file in step too, for whoever hasn't moved yet.
     */
    pairServer(how: { url: string; code: string; person: { id: string; name: string; email: string } | null; name?: string; device?: string }) {
      return serial(async () => {
        const url = serverAddress(how.url);
        await sameDate(url);
        let res: Response;
        try {
          res = await fetchImpl(`${url}/sync/pair`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ code: how.code, person: how.person, name: how.name, device: how.device }),
            signal: AbortSignal.timeout(30_000),
          });
        } catch {
          throw new SyncSetupError(`Couldn't reach ${new URL(url).host}. Check the address, and that this device can reach it.`);
        }
        const body = (await res.json().catch(() => null)) as (Joined & { needName?: boolean }) | null;
        if (body?.needName) throw new NeedsNameError(body.error ?? 'Say what Amble should call you.');
        if (!res.ok || !body?.token || !body.member) throw new SyncSetupError(body?.error ?? "Your server didn't let this device in. Try again.");
        // Where this device synced before, to keep in step for the others a while.
        const from = settings?.target && settings.target.kind !== 'server' ? { target: settings.target, account: settings.account, md5: settings.md5, sites: settings.sites } : null;
        await joinServer(url, body, from);
        if (from && settings?.bridge) save({ bridge: { ...settings.bridge, code: await householdCode(url) } });
        return service.status();
      }).catch((err) => {
        if (err instanceof SyncSetupError) throw err;
        throw new SyncSetupError(failed(err));
      });
    },

    /** Stops keeping the Drive file in step. With a Google token, the invite comes off the file too. */
    endBridge(token?: string) {
      return serial(async () => {
        const b = settings?.bridge;
        if (!b) return;
        if (token) await createDrive(token, fetchImpl).setProperties(b.target.fileId, { [JOIN_PROPERTY]: null }).catch(() => {});
        const target = settings?.target;
        if (target?.kind === 'server' && target.url && settings?.serverToken) {
          await serverCall(target.url, settings.serverToken, '/sync/server/codes/household', { method: 'DELETE' }).catch(() => {});
        }
        save({ bridge: null });
      });
    },

    /** One round of sync. Returns how many rows changed here, so the app knows to refresh. A Drive round needs a Google token. */
    run(token?: string) {
      return serial(async () => {
        const target = settings?.target;
        merged = 0;
        if (!target) return { merged, uploaded: false, error: null as string | null };
        try {
          if (target.kind === 'server') {
            const uploaded = await serverRound(target);
            // Moved from Drive: the file comes along while there's a token for it, and anything new
            // from it goes straight on to the server. Its problems are its own; the server's round stands.
            if (settings?.bridge && token && target.url) {
              try {
                if ((await bridgeRound(createDrive(token, ask), target.url)) > 0) await serverRound(target);
              } catch (err) {
                const b = settings?.bridge;
                // Out of the household as Drive has it, they've nothing more to do with that file.
                if (err instanceof TakenOut) save({ bridge: null });
                else if (b) save({ bridge: { ...b, error: err instanceof DriveAuthError ? 'Google needs you to sign in again.' : err instanceof Error ? err.message : String(err) } });
              }
            }
            return { merged, uploaded, error: null };
          }
          if (!token) throw new DriveAuthError(401, 'No token.');
          const uploaded = await round(createDrive(token, ask), target);
          return { merged, uploaded, error: null };
        } catch (err) {
          if (!(err instanceof TakenOut)) return { merged, uploaded: false, error: failed(err) };
          // As with a server that signed this device out, what's here stays, and is on its own from now on.
          const error = `Someone took you out of “${target.name}”, so this device stopped syncing with it. What was here still is.`;
          save({ ...STOPPED, error });
          stopCapture(db);
          return { merged, uploaded: false, error };
        }
      });
    },

    /** A file's bytes from the household's server, for one this device doesn't have; null without a server, or when it lacks them too. */
    async fileFromServer(sha256: string): Promise<ReadableStream<Uint8Array> | null> {
      const target = settings?.target;
      const token = settings?.serverToken;
      if (target?.kind !== 'server' || !target.url || !token) return null;
      const res = await fetchImpl(`${target.url}/sync/files/${sha256}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5 * 60_000) }).catch(() => null);
      return res?.ok && res.body ? res.body : null;
    },

    /** Asks the household's server about its own settings (server/settings.ts), as this device's person. */
    async askServer(path: string, init: RequestInit = {}) {
      const target = settings?.target;
      const token = settings?.serverToken;
      if (target?.kind !== 'server' || !target.url || !token) throw new SyncSetupError("This device doesn't sync with a server.");
      return serverCall(target.url, token, `/sync/server${path}`, init);
    },

    /** The household's server's AI model, for a device with none of its own: where to ask, and what it is. */
    remoteAi(): RemoteAi | null {
      const target = settings?.target;
      if (target?.kind !== 'server' || !target.url || !settings?.serverToken || !settings.serverAi) return null;
      return { url: target.url, token: settings.serverToken, ...settings.serverAi };
    },

    /** Where a phone's background check reads the household from: the Drive file, or the server and this device's sign-in there. */
    background() {
      const target = settings?.target;
      if (!target) return null;
      if (target.kind === 'server') return target.url && settings?.serverToken ? { server: target.url, token: settings.serverToken } : null;
      return { fileId: target.fileId, email: settings?.account?.email ?? null };
    },

    /** What this Google account has from Amble: household files it made or picked, and whether it has a hidden copy of its own. */
    async found(token: string) {
      const drive = createDrive(token, fetchImpl);
      const [households, personal] = await Promise.all([
        drive.find(`appProperties has { key='${HOUSEHOLD_PROPERTY.key}' and value='${HOUSEHOLD_PROPERTY.value}' }`),
        drive.find(`name = '${PERSONAL_FILE}'`, true),
      ]);
      return { households, personal: personal.length > 0 };
    },

    /** Who the household file is shared with. */
    async people(token: string) {
      const target = settings?.target;
      if (target?.kind !== 'household') return [];
      return createDrive(token, fetchImpl).permissions(target.fileId);
    },

    /**
     * Shares the household file with someone's Google account, and adds them to the household so
     * tasks can go to them before they've joined. Google emails them a link.
     */
    async share(token: string, email: string, name: string, from: string) {
      const target = settings?.target;
      if (target?.kind !== 'household') throw new SyncSetupError('Make a household first, then share it.');
      const address = email.trim().toLowerCase();
      await createDrive(token, fetchImpl).share(
        target.fileId,
        address,
        `${from} is sharing their Amble household with you. Open Amble, choose “Join a household”, and pick this file.`,
      );
      if (!db.select().from(members).where(eq(members.email, address)).get()) {
        const timezone = db.select({ tz: members.timezone }).from(members).get()?.tz ?? 'UTC';
        db.insert(members).values({ ...NEW_MEMBER, email: address, name: name.trim() || address.split('@')[0]!, timezone }).run();
      }
      service.stamp();
    },

    /** Takes the household file (the one it moved from, on a server) away from someone who's out of the household, so their devices can't go on using it. */
    async unshare(token: string, email: string) {
      const target = settings?.target?.kind === 'server' ? settings.bridge?.target : settings?.target;
      if (target?.kind !== 'household') return;
      const drive = createDrive(token, fetchImpl);
      const theirs = (await drive.permissions(target.fileId)).find((p) => p.role !== 'owner' && p.emailAddress?.toLowerCase() === email.toLowerCase());
      if (theirs) await drive.unshare(target.fileId, theirs.id);
    },

    /**
     * Stops syncing this copy. The Drive file, or the server's copy, stays for other devices and for
     * coming back. Changes here go on being recorded, so coming back brings them along, and how far
     * it had got is kept, so what's removed there meanwhile doesn't come back with it.
     */
    off() {
      return serial(async () => {
        const target = settings?.target;
        if (!target) return;
        // Signs this device out of the server, if it can still reach it.
        if (target.kind === 'server' && target.url && settings?.serverToken) {
          await fetchImpl(`${target.url}/sync/token`, { method: 'DELETE', headers: { authorization: `Bearer ${settings.serverToken}` }, signal: AbortSignal.timeout(10_000) }).catch(() => {});
        }
        const { sites, syncedAt, unsent } = settings!;
        save({ ...STOPPED, left: placeOf(target), ...(!unsent && { sites, syncedAt }) });
      });
    },
  };
  return service;
}

export type SyncService = ReturnType<typeof createSyncService>;

// How long a file the server didn't have either goes unasked for, so a page showing it doesn't ask
// again on every look.
const MISSED_MS = 5 * 60_000;

/**
 * A device's file store that, when it syncs with the household's server, fills in files added on
 * other devices: the first time one is opened here it comes from the server, and stays.
 */
export function filesThroughServer(store: FileStore, sync: Pick<SyncService, 'fileFromServer'>, limit: number): FileStore {
  const fetching = new Map<string, Promise<StoredFile | null>>();
  const missed = new Map<string, number>();
  async function fetchOne(sha256: string) {
    const body = await sync.fileFromServer(sha256);
    if (!body) {
      missed.set(sha256, Date.now());
      return null;
    }
    // Kept under the hash of what actually came, so bytes that aren't this file are never served as it.
    const saved = await store.save(body, limit);
    return saved.sha256 === sha256 ? store.get(sha256) : null;
  }
  return {
    ...store,
    async get(sha256) {
      const here = await store.get(sha256);
      if (here || Date.now() - (missed.get(sha256) ?? 0) < MISSED_MS) return here;
      let pending = fetching.get(sha256);
      if (!pending) {
        pending = fetchOne(sha256)
          .catch(() => null)
          .finally(() => fetching.delete(sha256));
        fetching.set(sha256, pending);
      }
      return pending;
    },
  };
}

/**
 * Moves everything one member did or owns onto another, then removes the first: for a device that
 * started on its own and then joins a household its person was already in.
 */
export function adoptMember(db: Db, from: string, to: string) {
  if (from === to) return;
  const client = db.$client;
  db.transaction(() => {
    const tablesList = client.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as { name: string }[];
    for (const { name } of tablesList) {
      const keys = client.prepare(`PRAGMA foreign_key_list("${name}")`).all() as { table: string; from: string }[];
      for (const k of keys.filter((k) => k.table === 'members')) {
        // A row that would clash (the same day, or a reminder on the same task) gives way to theirs.
        client.prepare(`UPDATE OR IGNORE "${name}" SET "${k.from}" = ? WHERE "${k.from}" = ?`).run(to, from);
        client.prepare(`DELETE FROM "${name}" WHERE "${k.from}" = ?`).run(from);
      }
    }
    client.prepare(`DELETE FROM members WHERE id = ?`).run(from);
    // Another of their devices may still be the old one, and isn't out of the household: it follows them over.
    foldInto(db, 'members', from, to);
  });
}

function foldInto(db: Db, tbl: string, from: string, to: string) {
  const [fromPk, toPk] = [JSON.stringify([from]), JSON.stringify([to])];
  db.insert(syncAliases).values({ tbl, fromPk, toPk }).onConflictDoUpdate({ target: [syncAliases.tbl, syncAliases.fromPk], set: { toPk } }).run();
}

/**
 * When a device joins, groups it made on its own that the household (`remote`) already has by name
 * (the starter groups both began with) fold into the household's, with everything in them.
 */
export function foldDuplicateGroups(db: Db, remote: SyncState) {
  const all = db.select().from(groups).all();
  const shared = new Set(remote.tables.groups?.rows.map(([pk]) => (JSON.parse(pk) as string[])[0]));
  const localOnly = new Set(all.map((g) => g.id).filter((id) => !shared.has(id)));
  const key = (g: (typeof all)[number]) => `${g.kind}|${g.name.trim().toLowerCase()}|${g.privateTo ?? ''}`;
  const theirs = new Map(all.filter((g) => !localOnly.has(g.id) && !g.archivedAt).map((g) => [key(g), g.id]));
  db.transaction(() => {
    for (const g of all.filter((g) => localOnly.has(g.id))) {
      const into = theirs.get(key(g));
      if (!into) continue;
      db.update(tasks).set({ groupId: into }).where(eq(tasks.groupId, g.id)).run();
      db.update(tasks).set({ listId: into }).where(eq(tasks.listId, g.id)).run();
      db.update(listItems).set({ groupId: into }).where(eq(listItems.groupId, g.id)).run();
      db.delete(groups).where(eq(groups.id, g.id)).run();
      // Another device may still have it, and add to it before hearing from this one: that follows it over.
      foldInto(db, 'groups', g.id, into);
    }
  });
}
