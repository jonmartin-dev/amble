// Runs the whole test suite on the WebAssembly SQLite that the device app uses (server/db/wasm.ts).
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const vitest = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url));
const child = spawn(process.execPath, [vitest, 'run', ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, AMBLE_SQLITE: 'wasm' },
});
child.on('exit', (code) => process.exit(code ?? 1));
