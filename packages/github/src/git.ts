import { execFile } from 'node:child_process'
import { GitHubError } from './errors'

export interface GitCall {
  args: Array<string>
  cwd?: string
  /** The complete environment. Nothing is inherited from the server process. */
  env: Record<string, string>
  signal?: AbortSignal
  timeoutMs: number
}

export type GitRunner = (call: GitCall) => Promise<{ stdout: string }>

const MAX_BUFFER = 8 * 1024 * 1024

/** Run the system `git` with an argument array (no shell) and exactly the environment given. */
export const runGit: GitRunner = (call) =>
  new Promise((resolve, reject) => {
    execFile(
      'git',
      call.args,
      {
        cwd: call.cwd,
        env: call.env,
        timeout: call.timeoutMs,
        maxBuffer: MAX_BUFFER,
        signal: call.signal,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr || error.message)
            .toString()
            .trim()
            .split('\n')
            .slice(0, 5)
            .join(' | ')
          reject(new GitHubError('git', `git failed: ${detail}`, { cause: error }))
          return
        }
        resolve({ stdout })
      },
    )
  })
