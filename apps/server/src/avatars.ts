// Only ever contact GitHub's public avatar CDN, with no installation token,
// cookies, referrer, repository name, or user-supplied URL. Never follow redirects.
import { Cache, Effect } from 'effect'
import type { Fetcher } from './model-metadata'

const MAX_BYTES = 96 * 1024
const signatures = new Map<string, ReadonlyArray<number>>([
  ['image/png', [137, 80, 78, 71, 13, 10, 26, 10]],
  ['image/jpeg', [255, 216, 255]],
  ['image/webp', [82, 73, 70, 70]],
])

async function avatar(fetcher: Fetcher, id: string, signal: AbortSignal) {
  const response = await fetcher(`https://avatars.githubusercontent.com/u/${id}?s=80`, {
    method: 'GET',
    redirect: 'error',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    headers: { accept: 'image/png, image/jpeg, image/webp' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
  })
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
  const signature = signatures.get(type)
  if (
    response.status !== 200 ||
    !signature ||
    Number(response.headers.get('content-length')) > MAX_BYTES
  ) {
    await response.body?.cancel()
    return undefined
  }
  const reader = response.body?.getReader()
  if (!reader) {
    return undefined
  }
  const chunks: Array<Uint8Array> = []
  let length = 0
  for (;;) {
    const part = await reader.read()
    if (part.done) {
      break
    }
    length += part.value.byteLength
    if (length > MAX_BYTES) {
      await reader.cancel()
      return undefined
    }
    chunks.push(part.value)
  }
  const bytes = Buffer.concat(chunks)
  if (!signature.every((b, i) => bytes[i] === b)) {
    return undefined
  }
  if (type === 'image/webp' && bytes.toString('ascii', 8, 12) !== 'WEBP') {
    return undefined
  }
  return { type, bytes }
}

export const avatarCache = (fetcher: Fetcher) =>
  Effect.runSync(
    Cache.makeWith(
      (id: string) =>
        Effect.tryPromise({
          try: (signal) => avatar(fetcher, id, signal),
          catch: () => new Error('Avatar unavailable'),
        }).pipe(Effect.catch(() => Effect.succeed(undefined))),
      {
        capacity: 128,
        timeToLive: (exit) => (exit._tag === 'Success' && exit.value ? '1 hour' : '30 seconds'),
      },
    ),
  )
