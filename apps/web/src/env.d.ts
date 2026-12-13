/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly ROOK_BUILD?: {
    version: string
    repository: string
    sha: string
    channel: 'dev' | 'edge' | 'release'
  }
}
