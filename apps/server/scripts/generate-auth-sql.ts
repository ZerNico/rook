// Development-time helper: prints the SQL Better Auth expects for Rook's auth
// options against an empty database. Review the output and commit it as a new
// file under auth-migrations/; the server never generates schema at runtime.
import { getMigrations } from 'better-auth/db/migration'
import { DatabaseSync } from 'node:sqlite'
import { authOptions } from '../src/auth'

const database = new DatabaseSync(':memory:')
const { compileMigrations } = await getMigrations(
  authOptions({
    database,
    authKey: Buffer.alloc(32, 1).toString('base64'),
    baseURL: 'http://localhost',
    secureCookies: false,
  }),
)
process.stdout.write(`${await compileMigrations()}\n`)
