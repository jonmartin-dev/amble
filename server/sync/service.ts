// Keeping a copy of Amble in step with the household's other copies, through Google Drive or the
// household's own server. Through Drive, one file holds the state: in Amble's hidden folder in the
// person's own Drive when it's just them, or a shared "Amble household" file when it's a household.
// Each round downloads it if it changed, merges it in, and writes it back if this copy has changes
// it lacks. Two devices writing at once can overwrite each other; the next round notices its
// changes are missing and writes them again. A server (server/sync/hub.ts) answers the same two
// calls itself, merging what a device sends into its own copy, so nothing is ever overwritten. It
// also keeps the bytes of files on tasks, which Drive can't share: each device sends it the files
// added there, and fetches the rest when someone opens them.
import { eq } from 'drizzle-orm';
import type { AiEffort, AiProviderId } from '../../shared/ai.ts';
import { isAllowedEndpointUrl } from '../../shared/links.ts';
import type { RemoteAi } from '../ai/client.ts';
import type { Db } from '../db/open.ts';
import { attachments, groups, listItems, members, NEW_MEMBER, serverSettings, syncAliases, tasks } from '../db/schema.ts';
import type { FileStore, StoredFile } from '../domain/files.ts';
import { latestReading, startCapture, stamp, stopCapture } from './capture.ts';
import { createDrive, DriveAuthError, DriveError, HOUSEHOLD_MIME, pack, unpack, type Drive, type DriveFile } from './drive.ts';
import { Clock, newSite } from './hlc.ts';
import { exportState, mergeState, missingAny, missingMine, NewerSchema, type SyncState } from './state.ts';

export const PERSONAL_FILE = 'almanac.state';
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
/** How long a phone that moved keeps the household's Drive file in step, for anyone who hasn't moved yet. */
const BRIDGE_MS = 30 * 24 * 60 * 60 * 1000;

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
  syncedAt: number | null;
  error: string | null;
  /** This device's sign-in to the household's server, when it syncs with one. */
  serverToken?: string | null;
  /** The server's AI model, which this device uses if it has none of its own. */
  serverAi?: { provider: AiProviderId; model: string; effort: AiEffort } | null;
  /** Files here (by SHA-256) the server is known to have, so they aren't asked about every round. */
  filesSent?: string[];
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
  /** The household's invite to the server, put on the file for the others; null when this person can't make one. */
  code: string | null;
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
  bridge: { name: string; account: string | null; syncedAt: string | null; error: string | null } | null;
}

export class SyncSetupError extends Error {}

/** The household's server needs a name for someone new before it lets this device in. */
export class NeedsNameError extends SyncSetupError {}

/** The household's server turned this device's sign-in down (it signed out there, or was removed). */
export class ServerAuthError extends Error {}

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

/** What a device does once it knows whose Google account it's syncing with (see server/local.ts). */
export type Adopt = (account: { email: string; name: string | null }, localGroups: Set<string>, remote: SyncState | null) => void;

/** What tells one place to sync with from another: the server's address, or the Drive file. */
const placeOf = (target: SyncTarget) => target.url ?? target.fileId;

const KEY = 'sync';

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
  hub = false,
  serverUrl,
  files,
}: {
  db: Db;
  schema: string;
  fetchImpl?: typeof fetch;
  adopt?: Adopt;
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
  clock.see(latestReading(db));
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

  let running: Promise<unknown> = Promise.resolve();
  /** One round at a time; a second caller waits for the first. */
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = running.then(fn, fn);
    running = result.catch(() => {});
    return result;
  }

  async function fetchState(drive: Drive, file: DriveFile): Promise<SyncState> {
    return unpack<SyncState>(await drive.download(file.id));
  }

  // ---- the household's own server ------------------------------------------------------------

  async function serverCall(url: string, token: string, path: string, init: RequestInit = {}, timeoutMs = 30_000) {
    let res: Response;
    try {
      res = await fetchImpl(`${url}${path}`, {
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
      throw new SyncSetupError(body?.error ?? `Your server answered ${res.status}.`);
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
    const merged = mergeState(db, clock, back, schema).changed;
    save({ md5: res.headers.get('etag'), sites: back.sites });
    return merged;
  }

  /** What the server has, if it changed since the last round: merged in here. */
  async function takeFromServer(url: string, token: string) {
    const known = settings?.md5;
    const res = await serverCall(url, token, '/sync/state', { headers: known ? { 'if-none-match': known } : {} });
    if (res.status === 304) return { merged: 0, remote: null };
    const remote = await unpack<SyncState>(new Uint8Array(await res.arrayBuffer()));
    const merged = mergeState(db, clock, remote, schema).changed;
    save({ md5: res.headers.get('etag'), sites: remote.sites });
    return { merged, remote };
  }

  /** Joins the household's server once it let this device in: what it has comes in first, then this copy's own. */
  async function joinServer(url: string, body: Joined) {
    const account = { email: body.member.email.toLowerCase(), name: body.member.name };
    const localGroups = new Set(db.select({ id: groups.id }).from(groups).all().map((g) => g.id));
    record(url);
    save({ md5: null, sites: {} });
    const { remote } = await takeFromServer(url, body.token);
    adopt?.(account, localGroups, remote);
    const target: SyncTarget = { kind: 'server', fileId: '', name: body.name || new URL(url).host, owner: null, url };
    save({ target, account, serverToken: body.token, error: null, householdServer: null, householdJoin: null, left: null });
    await serverRound(target, true);
  }

  /** `send` sends this copy's state whatever it knows of its changes: what was here before it recorded any has no time to go by. */
  async function serverRound(target: SyncTarget, send = false) {
    const token = settings?.serverToken;
    if (!target.url || !token) throw new ServerAuthError('No sign-in.');
    let { merged } = await takeFromServer(target.url, token);
    let uploaded = false;
    // Carrying changes from a Drive file too, it sends what it took in from there as well as its own.
    const missing = settings?.bridge ? missingAny : missingMine;
    if (missing(db, clock, { v: 1, schema, sites: settings?.sites ?? {}, tables: {} }) || send) {
      merged += await sendToServer(target.url, token);
      uploaded = true;
    }
    save({ syncedAt: Date.now(), error: null });
    // After the household, so the server knows the files these bytes belong to. A file that doesn't
    // make it waits for the next round; the rest of sync doesn't wait on it.
    await sendFiles(target.url, token).catch((err: unknown) => console.warn("Files didn't reach the server:", err));
    return { merged, uploaded };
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

  /** Sends the server the files kept on this device that it doesn't have yet. */
  async function sendFiles(url: string, token: string) {
    if (!files) return;
    const used = filesInUse();
    const known = settings?.filesSent ?? [];
    const sent = new Set(known.filter((sha) => used.has(sha)));
    const have: string[] = [];
    for (const sha of used) if (!sent.has(sha) && (await files.get(sha))) have.push(sha);
    if (have.length) {
      const res = await serverCall(url, token, '/sync/files/check', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ have }) });
      const { need, stored } = (await res.json()) as { need: string[]; stored: string[] };
      for (const sha of stored) sent.add(sha);
      for (const sha of need) {
        const file = await files.get(sha);
        if (!file) continue;
        // Up to 25 MB, so a slow connection gets longer than the usual half a minute.
        await serverCall(url, token, `/sync/files/${sha}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: (await file.bytes()) as BodyInit }, 5 * 60_000);
        sent.add(sha);
        save({ filesSent: [...sent] });
      }
    }
    if (sent.size !== known.length || have.length) save({ filesSent: [...sent] });
  }

  async function upload(drive: Drive, target: SyncTarget) {
    const state = exportState(db, clock, schema);
    const file = await drive.update(target.fileId, await pack(state));
    save({ md5: file.md5Checksum ?? null, sites: state.sites });
  }

  /** One round with the file: take in what changed there, then send what it lacks (`send` as for a server's round). */
  async function round(drive: Drive, target: SyncTarget, send = false) {
    const file = await drive.meta(target.fileId);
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
    let merged = 0;
    let remoteSites = settings?.sites ?? {};
    if (file.md5Checksum !== settings?.md5) {
      const remote = await fetchState(drive, file);
      merged = mergeState(db, clock, remote, schema).changed;
      remoteSites = remote.sites;
      save({ md5: file.md5Checksum ?? null, sites: remote.sites });
    }
    let uploaded = false;
    if (missingMine(db, clock, { v: 1, schema, sites: remoteSites, tables: {} }) || send) {
      await upload(drive, target);
      uploaded = true;
    }
    save({ syncedAt: Date.now(), error: null });
    return { merged, uploaded };
  }

  /**
   * For a device that moved to the server from Drive: one round with the Drive file it came from.
   * What's new there comes in (and goes on to the server next round); what the file lacks goes out.
   * The file says where the household went, and carries the invite for the others to follow.
   */
  async function bridgeRound(drive: Drive, url: string) {
    const b = settings?.bridge;
    if (!b) return 0;
    if (b.until < Date.now()) {
      save({ bridge: null });
      return 0;
    }
    const file = await drive.meta(b.target.fileId);
    if (file.trashed) {
      save({ bridge: null });
      return 0;
    }
    const wanted = { [SERVER_PROPERTY]: url, [JOIN_PROPERTY]: b.code };
    if (file.properties?.[SERVER_PROPERTY] !== url || (file.properties?.[JOIN_PROPERTY] ?? null) !== b.code) {
      await drive.setProperties(b.target.fileId, wanted).catch((err: unknown) => console.warn("Couldn't note the server on the household file:", err));
    }
    let merged = 0;
    let { md5, sites } = b;
    if (file.md5Checksum !== b.md5) {
      const remote = await fetchState(drive, file);
      merged = mergeState(db, clock, remote, schema).changed;
      md5 = file.md5Checksum ?? null;
      sites = remote.sites;
    }
    // What came from the server goes on to the file, not just this device's own.
    if (missingAny(db, clock, { v: 1, schema, sites, tables: {} })) {
      const state = exportState(db, clock, schema);
      md5 = (await drive.update(b.target.fileId, await pack(state))).md5Checksum ?? null;
      sites = state.sites;
    }
    save({ bridge: { ...b, md5, sites, syncedAt: Date.now(), error: null } });
    return merged;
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
        syncedAt: settings?.syncedAt ? new Date(settings.syncedAt).toISOString() : null,
        error: settings?.error ?? null,
        waiting: on && missingMine(db, clock, { v: 1, schema, sites: settings?.sites ?? {}, tables: {} }),
        householdServer: settings?.target?.kind === 'household' ? (settings.householdServer ?? null) : null,
        householdJoin: settings?.target?.kind === 'household' ? (settings.householdJoin ?? null) : null,
        bridge:
          settings?.target?.kind === 'server' && settings.bridge
            ? {
                name: settings.bridge.target.name,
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
     * Whatever's already in the file comes in first, then this copy's own data goes out.
     */
    connect(token: string, how: { mode: 'personal' } | { mode: 'create'; name: string } | { mode: 'join'; fileId: string }) {
      return serial(async () => {
        const drive = createDrive(token, fetchImpl);
        const { user } = await drive.about();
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

        const localGroups = new Set(db.select({ id: groups.id }).from(groups).all().map((g) => g.id));
        record(file?.id ?? null);
        let remote: SyncState | null = null;
        if (file) {
          remote = await fetchState(drive, file);
          mergeState(db, clock, remote, schema);
        }
        adopt?.(account, localGroups, remote);

        if (!file) {
          const state = exportState(db, clock, schema);
          file =
            how.mode === 'personal'
              ? await drive.create({ name: PERSONAL_FILE, parents: ['appDataFolder'] }, await pack(state))
              : await drive.create(
                  {
                    name: how.mode === 'create' ? how.name : 'Amble household',
                    mimeType: HOUSEHOLD_MIME,
                    appProperties: { [HOUSEHOLD_PROPERTY.key]: HOUSEHOLD_PROPERTY.value },
                    description: "Amble keeps your household's tasks and lists in step through this file. Leave it here; Amble reads and writes it.",
                  },
                  await pack(state),
                );
          save({ md5: file.md5Checksum ?? null, sites: state.sites });
        } else {
          save({ md5: file.md5Checksum ?? null, sites: remote?.sites ?? {} });
        }
        const target: SyncTarget = { kind, fileId: file.id, name: file.name, owner: file.owners?.[0]?.emailAddress?.toLowerCase() ?? null };
        save({ target, account, error: null, left: null });
        await round(drive, target, remote != null);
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
        await joinServer(url, body);
        if (from) {
          // An invite for the rest of the household, if this person can make one; without it they each need a code.
          const code = await serverCall(url, body.token, '/sync/server/codes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ for: 'household' }) })
            .then(async (r) => ((await r.json()) as { code: string }).code)
            .catch(() => null);
          save({ bridge: { ...from, code, until: Date.now() + BRIDGE_MS, syncedAt: null, error: null } });
        }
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
        if (!target) return { merged: 0, uploaded: false, error: null as string | null };
        try {
          if (target.kind === 'server') {
            const result = await serverRound(target);
            // Moved from Drive: the file comes along while there's a token for it, and anything new
            // from it goes straight on to the server. Its problems are its own; the server's round stands.
            if (settings?.bridge && token && target.url) {
              try {
                if ((await bridgeRound(createDrive(token, fetchImpl), target.url)) > 0) result.merged += (await serverRound(target)).merged;
              } catch (err) {
                const b = settings?.bridge;
                if (b) save({ bridge: { ...b, error: err instanceof DriveAuthError ? 'Google needs you to sign in again.' : err instanceof Error ? err.message : String(err) } });
              }
            }
            return { ...result, error: null };
          }
          if (!token) throw new DriveAuthError(401, 'No token.');
          return { ...(await round(createDrive(token, fetchImpl), target)), error: null };
        } catch (err) {
          return { merged: 0, uploaded: false, error: failed(err) };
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

    /** Household files this Google account made or picked, for choosing one to join. */
    async households(token: string) {
      const drive = createDrive(token, fetchImpl);
      return drive.find(`appProperties has { key='${HOUSEHOLD_PROPERTY.key}' and value='${HOUSEHOLD_PROPERTY.value}' }`);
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

    /**
     * Stops syncing this copy. The Drive file, or the server's copy, stays for other devices and for
     * coming back. Changes here go on being recorded, so coming back brings them along.
     */
    off() {
      return serial(async () => {
        const target = settings?.target;
        // Signs this device out of the server, if it can still reach it.
        if (target?.kind === 'server' && target.url && settings?.serverToken) {
          await fetchImpl(`${target.url}/sync/token`, { method: 'DELETE', headers: { authorization: `Bearer ${settings.serverToken}` }, signal: AbortSignal.timeout(10_000) }).catch(() => {});
        }
        save({ left: target ? placeOf(target) : (settings?.left ?? null), target: null, account: null, md5: null, sites: {}, syncedAt: null, error: null, serverToken: null, serverAi: null, filesSent: [], householdServer: null, householdJoin: null, bridge: null });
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
  });
}

/**
 * When a device joins, groups it made on its own that the household already has by name (the
 * starter groups both began with) fold into the household's, with everything in them.
 */
export function foldDuplicateGroups(db: Db, localOnly: Set<string>) {
  const all = db.select().from(groups).all();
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
      db.insert(syncAliases).values({ tbl: 'groups', fromPk: JSON.stringify([g.id]), toPk: JSON.stringify([into]) }).onConflictDoUpdate({ target: [syncAliases.tbl, syncAliases.fromPk], set: { toPk: JSON.stringify([into]) } }).run();
    }
  });
}
