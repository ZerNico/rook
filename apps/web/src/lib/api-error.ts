/** The only error type the UI sees from the Rook API. `status` 0 means the server was unreachable. */
export class ApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
  get isNetwork() {
    return this.status === 0
  }
}

export const NETWORK_MESSAGE = 'Cannot reach the Rook server. Check that it is running.'
export const UNREADABLE_MESSAGE = 'The server returned an unreadable response.'
export const requestFailedMessage = (status: number) => `Request failed (${status})`
export const CONTRACT_MESSAGE = 'The request or response did not match the Rook API.'
