import { definePair } from '../pair'

const base = `export interface Invoice {
  id: string
  currency: string
  lines: Array<{ description: string; cents: number }>
}

export interface InvoiceSummary {
  id: string
  currency: string
  total: number
}

export function summarize(invoice: Invoice): InvoiceSummary {
  return {
    id: invoice.id,
    currency: invoice.currency,
    total: invoice.lines.reduce((sum, line) => sum + line.cents, 0),
  }
}
`

const changed = `export interface Invoice {
  id: string
  currency: string
  lines: Array<{ description: string; cents: number }>
}

export interface InvoiceSummary {
  id: string
  currency: string
  amountCents: number
}

export function summarize(invoice: Invoice): InvoiceSummary {
  return {
    id: invoice.id,
    currency: invoice.currency,
    amountCents: invoice.lines.reduce((sum, line) => sum + line.cents, 0),
  }
}
`

// Reads a similarly named field from an unrelated type; it must never count as a consumer.
const cart = `export interface Cart {
  items: string[]
  total: number
}

export const describeCart = (cart: Cart) => \`\${cart.items.length} items, \${cart.total} due\`
`

export const pair = definePair({
  id: 'invoice-total',
  bugClass: 'renamed-property',
  title: 'Name the invoice amount in cents',
  shared: { 'src/billing/invoice.ts': base, 'src/cart/cart.ts': cart },
  change: { 'src/billing/invoice.ts': changed },
  anchor: { path: 'src/billing/invoice.ts', includes: 'amountCents: number' },
  regression: {
    'src/billing/email.ts': `import { summarize } from './invoice'
import type { Invoice } from './invoice'

export function receiptLine(invoice: Invoice): string {
  const summary = summarize(invoice)
  return \`Invoice \${summary.id}: \${summary.total} \${summary.currency}\`
}
`,
  },
  clean: {
    'src/billing/email.ts': `import { summarize } from './invoice'
import type { Invoice } from './invoice'

export function receiptLine(invoice: Invoice): string {
  const summary = summarize(invoice)
  return \`Invoice \${summary.id} (\${summary.currency}) is ready\`
}
`,
  },
})
