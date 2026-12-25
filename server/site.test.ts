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

describe("the server's pages in a browser", () => {
  it('asks for HTTPS at its own address, leaving the rest of the domain alone', async () => {
    const hsts = async (origin: string) => (await server(origin).app.request(`${origin}/healthz`)).headers.get('strict-transport-security');
    expect(await hsts('https://home.example')).toBe('max-age=15552000');
    expect(await hsts('http://home.lan:18085')).toBeNull();
  });

  it('lets a browser on plain http say its forms came from here, and explains a form from elsewhere', async () => {
    const { app, code } = server('http://home.lan:18085');
    const signin = await app.request('http://home.lan:18085/auth/signin');
    // With no-referrer, the form's Origin would be "null", and there's no Sec-Fetch-Site over http.
    expect(signin.headers.get('referrer-policy')).toBe('same-origin');
    expect(await signin.text()).toContain('<meta name="referrer" content="same-origin">');
    const post = (origin: string) =>
      app.request('http://home.lan:18085/auth/code', { method: 'POST', headers: { origin, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ code: code() }) });
    expect((await post('http://home.lan:18085')).status).toBe(302);
    const other = await post('http://192.168.1.9:18085');
    expect(other.status).toBe(403);
    expect(await other.text()).toContain('http://home.lan:18085/server');
  });
});
