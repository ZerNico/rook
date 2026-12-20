#!/usr/bin/env vpx
// Rook CLI: local review, config explain and provider test. Never writes to GitHub.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { resolveModelLimits } from '@rook/core'
import type { Finding } from '@rook/core'
import { readLimits } from './limits'
import { explainPolicy, inspectChange, review, runEffect, testProvider } from '@rook/reviewer'
import type { ModelConfig } from '@rook/reviewer'
import { renderChecks, renderMarkdown, renderProgress } from './render'

const HELP = `Usage:
  rook review --base <ref> [--head <ref>] [options]
  rook config explain [--rev <ref>] [--path <file>] [--repo <dir>]
  rook provider test [--base-url <url>] [--model <name>]

Review options:
  --repo, -C <dir>      Git repository (working or bare). Default: current directory
  --base <ref>          Target branch or commit (trusted; policy is read here)
  --head <ref>          Change to review. Default: HEAD
  --title <text>        Pull request title (treated as untrusted data)
  --format <fmt>        markdown (default) or json
  --previous <file>     JSON result of an earlier review; its findings are not repeated
  --context-only        Print the filtered inventory, policy and model limits, without inference
  --quiet               No progress on stderr

Model options (flags override environment):
  --base-url <url>      OpenAI-compatible endpoint, e.g. https://api.example.com/v1  [ROOK_MODEL_BASE_URL]
  --model <name>        Model name                                                   [ROOK_MODEL]
  --context-window <n>  Total context tokens per request                            [ROOK_MODEL_CONTEXT_WINDOW_TOKENS]
  --max-input <n>       Provider input ceiling per request                          [ROOK_MODEL_MAX_INPUT_TOKENS]
  --max-output <n>      Output token ceiling and reserve per request                [ROOK_MODEL_MAX_OUTPUT_TOKENS]
  --api-key-file <f>    File containing the API key       [ROOK_MODEL_API_KEY_FILE or ROOK_MODEL_API_KEY]

Exit codes: 0 complete, 2 incomplete review, 1 error, 130 cancelled.
`

class UsageError extends Error {}

const options = {
  repo: { type: 'string', short: 'C' },
  base: { type: 'string' },
  head: { type: 'string' },
  title: { type: 'string' },
  format: { type: 'string' },
  previous: { type: 'string' },
  'context-only': { type: 'boolean' },
  quiet: { type: 'boolean' },
  'base-url': { type: 'string' },
  model: { type: 'string' },
  'api-key-file': { type: 'string' },
  'context-window': { type: 'string' },
  'max-input': { type: 'string' },
  'max-output': { type: 'string' },
  rev: { type: 'string' },
  path: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const

type Values = ReturnType<
  typeof parseArgs<{ options: typeof options; allowPositionals: true }>
>['values']

const readKeyFile = (file: string) => {
  const key = readFileSync(file, 'utf8').trim()
  if (!key) {
    throw new UsageError(`API key file ${file} is empty`)
  }
  return key
}

/** Model configuration from flags and ROOK_* environment. API keys are never accepted as flags. */
export const modelConfig = (values: Values, env: NodeJS.ProcessEnv = process.env): ModelConfig => {
  const baseUrl = values['base-url'] ?? env.ROOK_MODEL_BASE_URL
  const model = values.model ?? env.ROOK_MODEL
  if (!baseUrl) {
    throw new UsageError('Set --base-url or ROOK_MODEL_BASE_URL')
  }
  if (!model) {
    throw new UsageError('Set --model or ROOK_MODEL')
  }
  const keyFile = values['api-key-file'] ?? env.ROOK_MODEL_API_KEY_FILE
  if (env.ROOK_MODEL_API_KEY && env.ROOK_MODEL_API_KEY_FILE) {
    throw new UsageError('Set ROOK_MODEL_API_KEY or ROOK_MODEL_API_KEY_FILE, not both')
  }
  const apiKey = keyFile ? readKeyFile(keyFile) : env.ROOK_MODEL_API_KEY || undefined
  return { baseUrl, model, ...readLimits(values, env), ...(apiKey ? { apiKey } : null) }
}

const isFinding = (v: unknown): v is Finding =>
  typeof v === 'object' &&
  v !== null &&
  'path' in v &&
  typeof v.path === 'string' &&
  'title' in v &&
  typeof v.title === 'string'

const readPrevious = (file: string): Array<Finding> => {
  const data: unknown = JSON.parse(readFileSync(file, 'utf8'))
  const findings: unknown =
    typeof data === 'object' && data !== null && 'findings' in data ? data.findings : data
  if (!Array.isArray(findings)) {
    throw new UsageError(`${file} does not contain review findings`)
  }
  return findings.filter(isFinding)
}

const write = (text: string) => process.stdout.write(text.endsWith('\n') ? text : `${text}\n`)

export const main = async (argv: Array<string>, signal: AbortSignal): Promise<number> => {
  const { values, positionals } = parseArgs({
    args: argv,
    options,
    allowPositionals: true,
    strict: true,
  })
  const [command, sub] = positionals
  if (values.help || !command || command === 'help') {
    write(HELP)
    return command || values.help ? 0 : 1
  }
  const cwd = resolve(values.repo ?? process.cwd())

  if (command === 'review') {
    if (!values.base) {
      throw new UsageError('--base is required (e.g. --base main)')
    }
    const head = values.head ?? 'HEAD'
    const format = values.format ?? 'markdown'
    if (format !== 'markdown' && format !== 'json') {
      throw new UsageError('--format must be markdown or json')
    }
    if (values['context-only']) {
      const limits = resolveModelLimits(readLimits(values, process.env))
      const context = await runEffect(inspectChange(cwd, values.base, head), signal)
      if (format === 'json') {
        write(JSON.stringify({ ...context, limits }, null, 2))
      } else {
        write(
          [
            `Base ${context.baseTip} · merge base ${context.mergeBase} · head ${context.head}`,
            `Per request: ${limits.contextWindowTokens} context tokens (${limits.source}), up to ${limits.maxInputTokens} input / ${limits.maxOutputTokens} output`,
            ...context.policy,
            ...context.blocked.map((b) => `BLOCKED: ${b}`),
            '',
            context.diff || '(no reviewable changes)',
          ].join('\n'),
        )
      }
      return context.blocked.length > 0 ? 1 : 0
    }
    const model = modelConfig(values)
    const previous = values.previous ? readPrevious(values.previous) : undefined
    const result = await runEffect(
      review({
        cwd,
        base: values.base,
        head,
        model,
        ...(values.title ? { title: values.title } : null),
        ...(previous ? { previous } : null),
        onProgress: values.quiet
          ? undefined
          : (p) => process.stderr.write(`${renderProgress(p)}\n`),
      }),
      signal,
    )
    write(
      format === 'json'
        ? JSON.stringify(result, null, 2)
        : renderMarkdown(result, {
            base: values.base,
            head,
            model: model.model,
            comparing: Boolean(previous?.length),
          }),
    )
    return result.complete ? 0 : 2
  }

  if (command === 'config' && sub === 'explain') {
    const lines = await runEffect(explainPolicy(cwd, values.rev ?? 'HEAD', values.path), signal)
    write(lines.join('\n'))
    return lines.some((l) => l.startsWith('ERROR:')) ? 1 : 0
  }

  if (command === 'provider' && sub === 'test') {
    const model = modelConfig(values)
    process.stderr.write(
      `Testing ${new URL(model.baseUrl).host} (${model.model}) with synthetic prompts only.\n`,
    )
    const checks = await runEffect(testProvider(model), signal)
    write(renderChecks(checks))
    // Missing usage is estimated only for scheduling; actual spend remains unknown.
    return checks.filter((c) => c.name !== 'Usage reporting').every((c) => c.ok) ? 0 : 1
  }

  throw new UsageError(`Unknown command: ${positionals.join(' ')}`)
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  const controller = new AbortController()
  let interrupted = false
  process.on('SIGINT', () => {
    if (interrupted) {
      process.exit(130)
    }
    interrupted = true
    process.stderr.write('Cancelling…\n')
    controller.abort()
  })
  main(process.argv.slice(2), controller.signal)
    .then((code) => {
      process.exitCode = interrupted ? 130 : code
    })
    .catch((error: unknown) => {
      if (interrupted) {
        process.stderr.write('Cancelled.\n')
        process.exitCode = 130
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      process.stderr.write(`rook: ${message}\n`)
      if (
        error instanceof UsageError ||
        (error instanceof Error &&
          'code' in error &&
          typeof error.code === 'string' &&
          error.code.startsWith('ERR_PARSE_ARGS'))
      ) {
        process.stderr.write('Run rook --help for usage.\n')
      }
      process.exitCode = 1
    })
}
