import Icons from 'unplugin-icons/vite';
import { configDefaults, defineConfig } from 'vitest/config';

// Its own file, apart from vite.config.ts, because tests live beside the code in every folder and
// Vite's root is only web/.
export default defineConfig({
  root: import.meta.dirname,
  plugins: [Icons({ compiler: 'jsx', jsx: 'react' })],
  test: {
    // Worktrees of other sessions live under .claude/ and carry their own copy of every test.
    exclude: [...configDefaults.exclude, '.claude/**'],
    // `pnpm test:wasm` runs the suite on the WebAssembly SQLite the app's worker uses.
    setupFiles: process.env.AMBLE_SQLITE === 'wasm' ? ['server/testing/wasm.ts'] : [],
    // Only to catch a test that hangs. A sync test takes a second by itself, and over five on a slow
    // laptop with every core busy.
    testTimeout: 30_000,
    // material-color-utilities has extensionless ESM imports that only a bundler resolves.
    server: { deps: { inline: ['@material/material-color-utilities'] } },
    coverage: {
      provider: 'v8',
      // Every file counts, so one that no test touches shows up as 0% and not as missing.
      include: ['server/**/*.ts', 'shared/**/*.ts', 'web/src/**/*.{ts,tsx}'],
      exclude: ['**/*.test.ts', '**/*.d.ts', 'server/testing/**'],
      reporter: ['text-summary', 'html'],
      // Where a mistake costs someone their data or their plans. A little under what they are, so only
      // real untested work trips them. The screens have none: the browser checks cover those.
      thresholds: {
        'server/domain/**': { lines: 96, branches: 80 },
        'server/sync/**': { lines: 91, branches: 78 },
        'shared/**': { lines: 95, branches: 83 },
      },
    },
  },
});
