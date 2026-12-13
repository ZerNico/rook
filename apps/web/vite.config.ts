import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite-plus'

// These are public build inputs, never browser-exposed runtime configuration.
const repository = process.env.ROOK_BUILD_REPOSITORY ?? ''
const channel = process.env.ROOK_BUILD_CHANNEL ?? 'dev'
function revision() {
  const sha = process.env.ROOK_BUILD_REVISION
  if (sha) {
    return sha
  }
  try {
    return execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return ''
  }
}
const sha = revision()
const manifest: unknown = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
)
if (
  !manifest ||
  typeof manifest !== 'object' ||
  !('version' in manifest) ||
  typeof manifest.version !== 'string'
) {
  throw new Error('Missing workspace version')
}
if (
  (repository && !/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(repository)) ||
  (sha && !/^[a-f0-9]{40}$/.test(sha)) ||
  !['dev', 'edge', 'release'].includes(channel)
) {
  throw new Error('Invalid public build metadata')
}

export default defineConfig({
  define: {
    'import.meta.env.ROOK_BUILD': JSON.stringify({
      version: manifest.version,
      repository,
      sha,
      channel,
    }),
  },
  plugins: [
    {
      name: 'rook-license',
      apply: 'build',
      generateBundle() {
        for (const [fileName, source] of [
          ['LICENSE.txt', '../../LICENSE'],
          ['notices.txt', '../../THIRD_PARTY_NOTICES.md'],
          ['Geist.txt', 'node_modules/@fontsource-variable/geist/LICENSE'],
          ['Geist-Mono.txt', 'node_modules/@fontsource-variable/geist-mono/LICENSE'],
        ] as const) {
          this.emitFile({
            type: 'asset',
            fileName,
            source: readFileSync(new URL(source, import.meta.url)),
          })
        }
      },
    },
    tanstackRouter({ target: 'react', autoCodeSplitting: true, routesDirectory: './src/routes' }),
    react(),
    tailwindcss(),
  ],
  root: fileURLToPath(new URL('.', import.meta.url)),
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    license: { fileName: 'third-party-licenses.txt' },
    target: 'es2023',
    // Keep React cacheable across changes to the workspace and its route chunks.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'react-runtime',
              test: /[/\\]node_modules[/\\](?:react|react-dom|scheduler)[/\\]/,
            },
          ],
        },
      },
    },
  },
})
