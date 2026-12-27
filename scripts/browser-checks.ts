// Runs the browser checks, scripts/smoke.ts and scripts/everyday.ts, on the app as it is now: builds
// it, then gives each script a new demo household and a server of its own, and clears both away after.
// Usage: pnpm test:browser [smoke|everyday]
import { execFileSync, execSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const all = ['smoke', 'everyday'];
const asked = process.argv.slice(2);
if (asked.some((a) => !all.includes(a))) throw new Error(`Usage: pnpm test:browser [${all.join('|')}]`);

execSync('pnpm build', { stdio: 'inherit' });

async function freePort() {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as net.AddressInfo;
  probe.close();
  await once(probe, 'close');
  return port;
}

async function answers(url: string) {
  for (let i = 0; i < 60; i++) {
    if (await fetch(url).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`No answer from ${url}`);
}

// None of this computer's own settings for Amble (server/config.ts), so the checks mean the same
// everywhere and never spend anyone's AI key.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(AMBLE|ALMANAC|ANTHROPIC|OIDC|GOOGLE)_/i.test(name)));

for (const script of asked.length ? asked : all) {
  console.log(`\n${script}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amble-'));
  const url = `http://localhost:${await freePort()}`;
  execFileSync(process.execPath, ['scripts/demo.ts', dir, 'sam@example.com', 'Sam Rivera', 'alex@example.com'], { stdio: 'inherit', env });
  const server = spawn(process.execPath, ['server/index.ts'], {
    stdio: 'inherit',
    env: { ...env, AMBLE_DATA_DIR: dir, AMBLE_PUBLIC_URL: url, PORT: new URL(url).port, AMBLE_DEV_LOGIN: '1' },
  });
  const stopped = once(server, 'exit');
  try {
    await answers(`${url}/healthz`);
    const { status } = spawnSync(process.execPath, [`scripts/${script}.ts`, 'sam@example.com'], { stdio: 'inherit', env: { ...env, AMBLE_URL: url } });
    if (status !== 0) process.exitCode = 1;
  } finally {
    server.kill();
    await stopped;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
