import { createFileRoute } from '@tanstack/react-router'
import { SetupWizard } from '../../components/setup-wizard'
import type { WelcomeSearch } from '../../components/setup-wizard'
import { isSetupStep } from '../../lib/setup'
import { searchString } from '../../lib/search'

export const Route = createFileRoute('/_app/welcome')({
  validateSearch: (s: unknown): WelcomeSearch => {
    const step = searchString(s, 'step')
    return {
      step: isSetupStep(step) ? step : undefined,
      code: searchString(s, 'code')?.slice(0, 100),
      state: searchString(s, 'state')?.slice(0, 100),
    }
  },
  component: WelcomePage,
})

function WelcomePage() {
  return <SetupWizard search={Route.useSearch()} />
}
