import cloudflare from '@cloudflare/oxlint-config/vite-plus'
import { defineConfig } from 'vite-plus'

export default defineConfig({
  // Mirror the workspace tree in the Docker staging directory. Relative imports and
  // import.meta paths to migrations must survive; pnpm supplies third-party packages.
  pack: {
    entry: ['apps/server/src/main.ts', 'apps/cli/src/main.ts'],
    root: '.',
    platform: 'node',
    target: 'node24',
    format: 'esm',
    fixedExtension: true,
    unbundle: true,
    deps: { neverBundle: [/^(?!@rook\/)[@a-z]/] },
    dts: false,
  },
  run: { cache: false },
  lint: {
    extends: [cloudflare],
    env: cloudflare.env,
    ignorePatterns: [...(cloudflare.ignorePatterns ?? []), '**/routeTree.gen.ts', '**/dist/**'],
    options: { typeAware: true, typeCheck: false },
  },
  fmt: {
    singleQuote: true,
    semi: false,
    printWidth: 100,
    ignorePatterns: [
      '**/routeTree.gen.ts',
      '**/dist/**',
      '**/migrations/**',
      '**/*.md',
      // Release Please owns the manifest and rewrites it as compact JSON.
      '.release-please-manifest.json',
      'pnpm-lock.yaml',
    ],
  },
  test: { include: ['{apps,packages,evals,benchmarks}/**/*.test.{ts,tsx}'], testTimeout: 15_000 },
})
