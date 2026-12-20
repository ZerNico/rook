// Local evaluation only. Never fetch labels, check out code, post comments or
// silently pass a partial run to the judge as a clean review.
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { discoverModelLimits } from '../../apps/server/src/model-metadata'
import { classifyError } from '../../evals/score'
import { reviewWith, runEffect } from '../../packages/reviewer/src/index'
import type { ModelConfig } from '../../packages/reviewer/src/index'
import { prepare } from '../../packages/reviewer/src/snapshot'
import { loadModelConfig, redact } from '../model-config'
import { withPublicCommits } from '../public-git'
import { holdout, revision } from './selection'
import type { Entry } from './selection'

export async function reviewOne(
  cwd: string,
  entry: Entry,
  model: ModelConfig,
  investigators: 1 | 2,
) {
  const { base, head, title, body: description, repo, pr_number } = entry
  const snap = await runEffect(prepare({ cwd, base, head }))
  if (
    snap.baseTip !== base ||
    snap.head !== head ||
    snap.policy.errors.length ||
    !snap.files.length
  ) {
    throw new Error('ReviewBench snapshot is not reviewable')
  }
  const started = Date.now()
  let secondReads = 0
  let chargedTokens = 0
  const r = await runEffect(
    reviewWith(
      {
        cwd,
        base,
        head,
        title,
        description,
        model,
        onProgress: (p) => {
          if (p.message.startsWith('Taking a second look at group ')) {
            secondReads++
          }
        },
      },
      {
        budget: { investigators },
        onUsage: (_, cost) => {
          chargedTokens = cost
        },
      },
    ),
  )
  const agent = `rook-${investigators}`
  const metadata = {
    revision,
    head,
    investigators,
    secondReads,
    ms: Date.now() - started,
    complete: r.complete,
    coverage: r.coverage,
    usage: r.usage,
    chargedTokens,
    diagnostics: r.diagnostics,
  }
  const output = {
    pr: { repo, pr_number, base, head },
    agent,
    findings: r.findings.map((f) => ({
      file: f.path,
      start_line: f.line,
      end_line: f.line,
      message: [f.title, f.explanation, f.failureScenario].filter(Boolean).join('\n\n'),
      producer: agent,
    })),
  }
  return { metadata, output }
}

const log = (...parts: Array<number | string>) => process.stdout.write(parts.join(' ') + '\n')

async function main() {
  const [command, manifest, test, id, count, config, dir, ...extra] = process.argv.slice(2)
  if (!manifest || !test || extra.length) {
    throw new Error('Expected check or review with pinned catalogs')
  }
  const cases = await holdout(manifest, test)
  if (command === 'check') {
    for (const c of cases) {
      log(
        c.id,
        c.entry.files_changed,
        'files',
        c.entry.lines_added + c.entry.lines_removed,
        'changed lines',
      )
    }
    return
  }
  const entry = cases.find((c) => c.id === id)?.entry
  if (command !== 'review' || !entry || !config || !dir || (count !== '1' && count !== '2')) {
    throw new Error(
      'Expected review <manifest> <test catalog> <id> <1|2> <private config> <fresh directory>',
    )
  }
  const profile = await loadModelConfig(config)
  await mkdir(dir, { mode: 0o700 })
  const model = { ...profile, detectedLimits: await discoverModelLimits(globalThis.fetch, profile) }
  const { metadata, output } = await withPublicCommits(
    {
      repo: `review-bench/${entry.nwo.replace('/', '_')}`,
      commits: [entry.head, entry.base],
      depth: 64,
    },
    (cwd) => reviewOne(cwd, entry, model, count === '2' ? 2 : 1),
  )
  const save = (file: string, data: unknown) =>
    writeFile(join(dir, file), redact(JSON.stringify(data, null, 2), model) + '\n', {
      flag: 'wx',
      mode: 0o600,
    })
  await save('usage.json', metadata)
  await save(metadata.complete ? 'findings.json' : 'partial.json', output)
  log(
    id,
    metadata.complete ? 'complete' : 'incomplete',
    output.findings.length,
    'findings',
    metadata.secondReads,
    'independent reads',
    metadata.chargedTokens,
    'tokens charged',
  )
  if (!metadata.complete) {
    process.exitCode = 1
  }
}
if (import.meta.main) {
  await main().catch((error: unknown) => {
    process.stderr.write(
      `ReviewBench failed (${classifyError(error)}). Check the pinned catalogs, case ID and fresh output directory.\n`,
    )
    process.exitCode = 1
  })
}
