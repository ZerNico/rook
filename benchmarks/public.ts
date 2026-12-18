// Manual only. No PR text, future changes or reviewer labels enter the model's view.
// Fetch pinned public commits with Git; never check out, import or execute the code.
import { reviewWith, runEffect } from '../packages/reviewer/src/index'
import { classifyError } from '../evals/score'
import { prepare } from '../packages/reviewer/src/snapshot'
import { parseUnifiedDiff } from '../packages/github/src/diff'
import type { ModelConfig } from '../packages/reviewer/src/index'
import { loadModelConfig, redact } from './model-config'
import { isFetchError, withPublicCommits } from './public-git'

const revisions = [
  {
    id: 'audio',
    repo: 'k2-fsa/OmniVoice',
    pr: 179,
    anchors: [
      ['omnivoice/cli/demo.py', 233],
      ['omnivoice/cli/infer_batch.py', 98],
      ['omnivoice/utils/audio.py', 332],
    ],
    base: '30bb7acaf50221d6b8411739e9fc3c007b5d8eb9',
    head: 'c76998a3cb09a3e7ee95425a7ce00c9df61c7003',
  },
  {
    id: 'subtitles',
    repo: 'Open-LLM-VTuber/Open-LLM-VTuber-Web',
    pr: 26,
    anchors: [
      ['src/renderer/src/App.tsx', 46],
      ['src/renderer/src/components/sidebar/setting/general.tsx', 129],
      ['src/renderer/src/hooks/sidebar/setting/use-general-settings.ts', 81],
    ],
    base: 'd176e7df2366952e3bacbf12cf9a8b18a4315932',
    head: '8245c6f2df29c70f9b98af3ea473b0d472f574f0',
  },
  {
    id: 'drawer',
    repo: 'manaflow-ai/cmux',
    pr: 1909,
    anchors: [
      ['Sources/ContentView.swift', 1447],
      ['Sources/FileBrowser/FileBrowserView.swift', 28],
      ['Sources/Panels/TextEditorPanelView.swift', 92],
    ],
    base: 'a592ed126ad5314f496671bd2da481744cd21bc0',
    head: '97c6f942bd37852e5784b8c9dc576eb1f1eb3cce',
  },
] as const

async function run(rev: (typeof revisions)[number], model?: ModelConfig) {
  return withPublicCommits({ repo: rev.repo, commits: [rev.head], depth: 24 }, async (cwd) => {
    const context = await runEffect(prepare({ cwd, base: rev.base, head: rev.head }))
    if (
      context.mergeBase !== rev.base ||
      context.head !== rev.head ||
      context.policy.errors.length > 0
    ) {
      throw new Error('Invalid comparison')
    }
    // Separately check review eligibility and publisher anchoring. These locations
    // never go into the review input. A reachable line is NOT a found issue.
    const publishable = parseUnifiedDiff(context.unifiedDiff)
    const eligible = rev.anchors.filter(
      ([path, line]) =>
        context.files.some((f) => f.path === path && f.added.has(line)) &&
        publishable.get(path)?.has(line),
    )
    const scope = {
      pr: `${rev.repo}#${rev.pr}`,
      reviewable: context.files.length,
      skipped: context.skipped.length,
      inventoryBytes: Buffer.byteLength(context.inventory),
      eligibleReferenceLines: eligible.length,
      referenceLines: rev.anchors.length,
    }
    if (!model) {
      return scope
    }
    const started = Date.now()
    const budget = { maxRequests: 16, maxToolCalls: 32, wallSeconds: 300, maxTokens: 180_000 }
    let phase = 'preparing'
    let candidates = 0
    const result = await runEffect(
      reviewWith(
        {
          cwd,
          base: rev.base,
          head: rev.head,
          model,
          onProgress: (event) => {
            if (event.phase === 'investigating' || event.phase === 'verifying') {
              phase = event.phase
            }
            if (event.phase === 'verifying') {
              candidates = Math.max(candidates, event.total ?? 0)
            }
          },
        },
        { budget },
      ),
    ).catch((error: unknown) => {
      process.stderr.write(
        `${rev.id}: last phase ${phase}, ${candidates} verification candidates, ${Date.now() - started} ms.\n`,
      )
      throw error
    })
    // Never auto-grade based only on line numbers: compare the actual claim to the written reference.
    return {
      ...scope,
      ms: Date.now() - started,
      complete: result.complete,
      coverage: result.coverage,
      diagnostics: result.diagnostics,
      skippedAtReview: result.skipped.length,
      candidates,
      unverified: result.rejected.filter((r) => r.reason.startsWith('Not verified:')).length,
      rejected: result.rejected.filter((r) => r.reason.startsWith('Rejected by verification:'))
        .length,
      tokenThresholdReached:
        result.usage.inputTokens !== null && result.usage.outputTokens !== null
          ? result.usage.inputTokens + result.usage.outputTokens >= budget.maxTokens
          : null,
      usage: result.usage,
      findings: result.findings.map(({ path, line, title, failureScenario }) => ({
        path,
        line,
        title,
        failureScenario,
      })),
    }
  })
}

async function main() {
  const args = process.argv.slice(2)
  if (args.some((a) => a !== '--live' && !revisions.some((r) => r.id === a))) {
    throw new Error('Usage: public.ts [--live] [audio | subtitles | drawer]')
  }
  const ids = args.filter((a) => a !== '--live')
  const model = args.includes('--live') ? await loadModelConfig(undefined) : undefined
  for (const rev of revisions.filter((r) => !ids.length || ids.includes(r.id))) {
    try {
      process.stdout.write(`${redact(JSON.stringify(await run(rev, model)), model)}\n`)
    } catch (error) {
      const action = isFetchError(error) ? 'Git fetch' : 'Review or preparation'
      const reason =
        error instanceof Error && /context_length_exceeded|context window/i.test(error.message)
          ? 'context limit'
          : classifyError(error)
      process.stderr.write(`${rev.id}: ${action} failed (${reason}); unscored.\n`)
      process.exitCode = 1
    }
  }
}
await main().catch(() => {
  process.stderr.write(
    'Check arguments and provider environment. See docs/research/public-replay.md.\n',
  )
  process.exitCode = 1
})
