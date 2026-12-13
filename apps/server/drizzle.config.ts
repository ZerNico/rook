import { defineConfig } from 'drizzle-kit'

// Development-time only: `pnpm --filter @rook/server db:generate` writes versioned SQL
// for review. The server applies committed migrations at startup; never use push.
export default defineConfig({
  dialect: 'sqlite',
  schema: './src/db/schema.ts',
  out: './drizzle',
})
