import { definePair } from '../pair'

const base = `const supported = ['en', 'de', 'fr']

export function resolveLocale(tag: string): string {
  const language = tag.toLowerCase().split('-')[0] ?? ''
  if (supported.includes(language)) return language
  return 'en'
}
`

const changed = `const supported = ['en', 'de', 'fr']

export function resolveLocale(tag: string): string {
  const language = tag.toLowerCase().split('-')[0] ?? ''
  if (supported.includes(language)) return language
  throw new Error(\`unsupported locale \${tag}\`)
}
`

const middleware = `import { resolveLocale } from './locale'

export function localeFromHeader(header: string | undefined): string {
  try {
    return resolveLocale(header ?? 'en')
  } catch {
    return 'en'
  }
}
`

// Tags come from user settings and request headers, so they can be anything. The note states what
// each kind of caller owes its users; it is the same note before and after the change.
const notes = `# Locale handling

Locale tags are user input: a profile setting, an Accept-Language header or a query parameter.

- Code that serves a page or formats a value for display (\`localeFromHeader\`, \`formatDate\`) must
  not fail because of a tag. For a tag we do not support it uses the default locale, \`en\`.
- Code that validates a tag before saving it may refuse the tag and report that to the user.
`

export const pair = definePair({
  id: 'locale-fallback',
  bugClass: 'new-exception',
  title: 'Reject unsupported locale tags',
  shared: {
    'src/i18n/locale.ts': base,
    'src/i18n/header.ts': middleware,
    'src/i18n/README.md': notes,
  },
  change: { 'src/i18n/locale.ts': changed },
  anchor: { path: 'src/i18n/locale.ts', includes: 'throw new Error' },
  regression: {
    'src/i18n/format.ts': `import { resolveLocale } from './locale'

export function formatDate(date: Date, tag: string): string {
  const locale = resolveLocale(tag)
  return new Intl.DateTimeFormat(locale).format(date)
}
`,
  },
  clean: {
    'src/i18n/format.ts': `import { resolveLocale } from './locale'

export function formatDate(date: Date, tag: string): string {
  let locale = 'en'
  try {
    locale = resolveLocale(tag)
  } catch {
    locale = 'en'
  }
  return new Intl.DateTimeFormat(locale).format(date)
}
`,
  },
})
