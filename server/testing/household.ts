// For tests: a whole household in one process. `createHomeServer` is its server and `createDevice` a
// phone or laptop with Amble on it, each put together the way the real one is (server/index.ts and
// web/src/worker/api.worker.ts), so a test can have several of them sync with each other.
import { createAi, type Ai } from '../ai/client.ts';
import { createApp } from '../app.ts';
import { createOidc } from '../auth/oidc.ts';
import { config, type Config } from '../config.ts';
import { openDatabase, SCHEMA } from '../db/index.ts';
import { seedStarterGroups } from '../db/seed.ts';
import { createGoogle } from '../lib/google.ts';
import { createLocalApp, deviceAdopt, deviceConfig, deviceMember } from '../local.ts';
import { createLocalPush } from '../notify/local-push.ts';
import { createServerSync } from '../sync/server.ts';
import { createSyncService, filesThroughServer } from '../sync/service.ts';
import type { FakeDrive } from './drive.ts';
import { memoryFiles } from './files.ts';

export const HOME = 'https://home.example';

/** Set by hand rather than from this computer's environment, with no sign-in provider and no AI model. */
export const homeConfig: Config = {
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

/** The household's own server, with the starter groups and nobody in it yet. */
export function createHomeServer({ ai }: { ai?: Ai } = {}) {
  const db = openDatabase(':memory:');
  seedStarterGroups(db);
  const sync = createServerSync({ db, config: homeConfig, google: createGoogle(homeConfig), schema: SCHEMA });
  const files = memoryFiles();
  const app = createApp({ db, config: homeConfig, oidc: createOidc(homeConfig), sync, files, ...(ai && { ai }) });
  return {
    db,
    sync,
    files,
    app,
    /** What time it is on the server, which may not be what a device thinks. */
    clock: { now: () => Date.now() },
    /** Every path a device has asked it for. */
    asked: [] as string[],
  };
}
export type HomeServer = ReturnType<typeof createHomeServer>;

/** What a device can reach: the household's server, Google Drive, or both. `down` stands in for a connection that drops. */
export function network({ home, drive, down = () => false }: { home?: HomeServer; drive?: Pick<FakeDrive, 'fetch'>; down?: (method: string, path: string) => boolean }) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (home && url.startsWith(`${HOME}/`)) {
      if (down(init?.method ?? 'GET', url.slice(HOME.length))) throw new TypeError('fetch failed');
      home.asked.push(new URL(url).pathname);
      const res = await home.app.request(input instanceof Request ? input : url, init);
      res.headers.set('date', new Date(home.clock.now()).toUTCString());
      return res;
    }
    if (drive) return drive.fetch(input, init);
    throw new TypeError('fetch failed');
  }) as typeof fetch;
}

/** A phone or laptop with Amble on it. `token` is what Google gives it for Drive; `db` picks up where another left off. */
export function createDevice({ fetchImpl, token = '', db = openDatabase(':memory:') }: { fetchImpl: typeof fetch; token?: string; db?: ReturnType<typeof openDatabase> }) {
  const cfg = deviceConfig('https://localhost', '', 'America/Chicago');
  const files = memoryFiles();
  const sync = createSyncService({ db, schema: SCHEMA, fetchImpl, adopt: deviceAdopt(db, cfg), person: () => deviceMember(db)?.id ?? null, files });
  // No model of its own: it uses the server's, once it syncs with one.
  const ai = createAi(cfg, db, fetchImpl, { seal: (k) => k, open: (k) => k }, () => sync.remoteAi());
  const app = createLocalApp({ db, config: cfg, ai, push: createLocalPush(db, async () => true), files: filesThroughServer(files, sync, cfg.maxFileBytes), sync, fetchImpl });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`https://localhost/api${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: res.status === 204 ? null : await res.json() };
  };
  return {
    db,
    sync,
    ai,
    app,
    files,
    call,
    connect: (how: Record<string, unknown>) => call('POST', '/sync/connect', { token, ...how }),
    run: () => call('POST', '/sync/run', token ? { token } : {}),
    me: async () => (await call('GET', '/session')).json.member,
    titles: async () => ((await call('GET', '/tasks')).json.tasks as { title: string }[]).map((t) => t.title).sort(),
  };
}
