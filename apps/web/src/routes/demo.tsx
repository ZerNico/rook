import { createFileRoute } from '@tanstack/react-router'
import { DemoApp } from '../demo/demo-app'
import type { ScenarioId } from '../demo/fixtures'
import { searchString } from '../lib/search'

// Deliberately public and backend-free: the demo is a client-only simulation.
// `?run=regression|clean|provider-failure` starts a live simulated run on load.
function scenarioOf(value: string | undefined): ScenarioId | undefined {
  return value === 'regression' || value === 'clean' || value === 'provider-failure'
    ? value
    : undefined
}

export const Route = createFileRoute('/demo')({
  validateSearch: (s: unknown): { run?: ScenarioId } => ({
    run: scenarioOf(searchString(s, 'run')),
  }),
  component: DemoRoute,
})

function DemoRoute() {
  const { run } = Route.useSearch()
  return <DemoApp autostart={run} />
}
