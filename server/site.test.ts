// The server's own pages: where signing in may lead back to, and the headers and form checks
// browsers go by.
import { describe, expect, it } from 'vitest';
import { createApp } from './app.ts';
import { makeCode } from './auth/pairing.ts';
import { createOidc } from './auth/oidc.ts';
import { config, type Config } from './config.ts';
import { openDatabase } from './db/index.ts';
import { members } from './db/schema.ts';
import { safeReturnTo } from './site.ts';

function server(origin: string) {
  const cfg: Config = { ...config, publicUrl: origin, basePath: '', publicOrigin: origin, appOrigins: [origin], secureCookies: origin.startsWith('https:'), devLogin: false, oidc: { ...config.oidc, clientId: '', clientSecret: '' } };
  const db = openDatabase(':memory:');
  const jo = db.insert(members).values({ email: 'jo@device.invalid', name: 'Jo', timezone: 'America/Chicago', role: 'admin' }).returning().get();
  return { app: createApp({ db, config: cfg, oidc: createOidc(cfg) }), code: () => makeCode(db, { kind: 'person', memberId: jo.id }).code };
}

describe('coming back after signing in', () => {
  it('goes to a page here, and nowhere else', () => {
    for (const ok of ['/server', '/oauth/authorize?client_id=https%3A%2F%2Fclaude.ai&state=a%2Fb', '/auth/app?redirect_uri=dev.jonmartin.amble%3A%2F%2Fsigned-in']) {
      expect(safeReturnTo(ok)).toBe(ok);
    }
    for (const bad of [undefined, '', 'server', 'https://evil.example', '//evil.example', '/\\evil.example', '/\t/evil.example', '/\n/evil.example', '\t//evil.example', '/.//evil.example', '/x/..//evil.example', '/\t\\evil.example']) {
      expect(safeReturnTo(bad), JSON.stringify(bad)).toBe('/server');
    }
  });

  it('holds for a code typed in from a crafted link', async () => {
    const { app, code } = server('https://home.example');
    const res = await app.request('https://home.example/auth/code', {
      method: 'POST',
      headers: { origin: 'https://home.example', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: code(), return: '/\t/evil.example' }),
    });
    expect(res.headers.get('location')).toBe('/server');
  });
});
