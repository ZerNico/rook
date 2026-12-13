import { definePair } from '../pair'

const retry = `export async function withRetry<T>(
  run: () => Promise<T>,
  options: { attempts: number },
): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt < options.attempts; attempt++) {
    try {
      return await run()
    } catch (error) {
      lastError = error
    }
  }
  throw lastError
}
`

const types = `export interface Order {
  id: string
  email: string
}
`

const templates = `import type { Order } from '../orders/types'

export const renderReceipt = (order: Order) => \`<p>Thanks for order \${order.id}.</p>\`
`

const base = `import { sendReceipt } from './mailer'
import { renderReceipt } from './templates'
import type { Order } from '../orders/types'

export async function dispatchReceipt(order: Order) {
  await sendReceipt(order.email, renderReceipt(order), order.id)
}
`

const changed = `import { withRetry } from '../util/retry'
import { sendReceipt } from './mailer'
import { renderReceipt } from './templates'
import type { Order } from '../orders/types'

export async function dispatchReceipt(order: Order) {
  await withRetry(() => sendReceipt(order.email, renderReceipt(order), order.id), { attempts: 3 })
}
`

// The contract of the remote mail service, as its integration notes state it. Identical before and
// after the change, and in both halves: only the code that calls the service differs.
const mailNotes = `# Mail service

\`POST /v1/messages\` sends one email per accepted request.

- A request that carries an \`idempotency-key\` header is de-duplicated: the service keeps the first
  response for that key for 24 hours and answers a repeat of the key with it, without sending again.
- A request without the header is never de-duplicated. Sending it twice sends two emails.
- The service can accept and send a message and still fail to answer, for example with a gateway
  timeout or a dropped connection. The caller then sees an error for a message that was delivered.
`

export const pair = definePair({
  id: 'receipt-retry',
  bugClass: 'non-idempotent-retry',
  title: 'Retry receipt delivery on failure',
  shared: {
    'src/util/retry.ts': retry,
    'src/orders/types.ts': types,
    'src/notify/templates.ts': templates,
    'src/notify/dispatch.ts': base,
    'src/notify/README.md': mailNotes,
  },
  change: { 'src/notify/dispatch.ts': changed },
  anchor: { path: 'src/notify/dispatch.ts', includes: 'await withRetry(' },
  regression: {
    'src/notify/mailer.ts': `export async function sendReceipt(to: string, html: string, orderId: string) {
  const response = await fetch('https://mail.example.invalid/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ to, html, orderId }),
  })
  if (!response.ok) throw new Error(\`mail failed: \${response.status}\`)
}
`,
  },
  clean: {
    'src/notify/mailer.ts': `export async function sendReceipt(to: string, html: string, orderId: string) {
  const response = await fetch('https://mail.example.invalid/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': \`receipt-\${orderId}\` },
    body: JSON.stringify({ to, html, orderId }),
  })
  if (!response.ok) throw new Error(\`mail failed: \${response.status}\`)
}
`,
  },
})
