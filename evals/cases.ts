// Paired regression/clean cases on synthetic Git histories. Within a pair the reviewed change is
// byte-identical; only unchanged code elsewhere differs, so a correct outcome needs repository
// investigation. One pair per file in `pairs/`: copy one, change the fixture and add it to the list
// below to extend the set. Order matters for existing tests: the first two pairs stay first.
import type { EvalCase } from './pair'
import { pair as archiveRoute } from './pairs/archive-route'
import { pair as asyncSettings } from './pairs/async-settings'
import { pair as cacheKey } from './pairs/cache-key'
import { pair as invoiceTotal } from './pairs/invoice-total'
import { pair as leaderboard } from './pairs/leaderboard'
import { pair as localeFallback } from './pairs/locale-fallback'
import { pair as nullLookup } from './pairs/null-lookup'
import { pair as orderSort } from './pairs/order-sort'
import { pair as paginate } from './pairs/paginate'
import { pair as receiptRetry } from './pairs/receipt-retry'
import { pair as uploadRead } from './pairs/upload-read'
import { pair as undefinedFlag } from './pairs/undefined-flag'
import { pair as workspaceProvision } from './pairs/workspace-provision'

export type { EvalCase, PairSpec } from './pair'

const pairs = [
  nullLookup,
  undefinedFlag,
  asyncSettings,
  localeFallback,
  invoiceTotal,
  archiveRoute,
  orderSort,
  uploadRead,
  leaderboard,
  paginate,
  receiptRetry,
  workspaceProvision,
  cacheKey,
]

export const cases: Array<EvalCase> = pairs.flat()
