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
    setupFiles: process.env.AMBLE_SQLITE === 'wasm' ? ['server/test-wasm.ts'] : [],
    // material-color-utilities has extensionless ESM imports that only a bundler resolves.
    server: { deps: { inline: ['@material/material-color-utilities'] } },
    coverage: {
      provider: 'v8',
      // Every file counts, so one that no test touches shows up as 0% and not as missing.
      include: ['server/**/*.ts', 'shared/**/*.ts', 'web/src/**/*.{ts,tsx}'],
      exclude: ['**/*.test.ts', '**/*.d.ts', 'server/testing/**', 'server/test-*.ts', 'server/ai/testing.ts', 'server/sync/fake-drive.ts', 'server/lib/memory-files.ts'],
      reporter: ['text-summary', 'json-summary', 'html'],
    },
  },
});
