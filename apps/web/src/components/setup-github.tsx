import { useId, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { appAccessList, isGithubLogin, webhookReachable } from '@rook/core'
import { FormError, TextField } from './form'
import { GithubConnectForm, submitManifest } from './github-connect'
import { Connected, StepFooter, StepFrame } from './setup-frame'
import { SelectField } from './select-field'
import { Button } from './ui/button'
import { RadioCard, RadioGroup } from './ui/radio-group'
import { Spinner } from './ui/spinner'
import { errorMessage } from '../lib/api'
import {
  repositoryDefaultsQuery,
  useSaveRepositoryDefaults,
  useStartRegistration,
} from '../lib/queries'
import { modeFor, postingOf } from '../lib/setup'
import type { Posting, SetupStep } from '../lib/setup'

const OWNERS = [
  { value: 'me', label: 'Your GitHub account' },
  { value: 'org', label: 'An organization' },
]

/** The origin the browser uses is the one the server builds the manifest from. */
const reachable = () => webhookReachable(window.location.origin)

export function GithubStep({
  slug,
  finished,
  focus,
  returning,
  onContinue,
}: {
  slug: string | undefined
  finished: Record<SetupStep, boolean>
  focus: boolean
  /** The manifest return being exchanged for credentials, or its error. */
  returning: { pending: boolean; error?: string }
  onContinue: () => void
}) {
  const footer = (
    <StepFooter>
      {slug ? (
        <Button className="h-10 px-4 sm:h-9" onClick={onContinue}>
          Continue
        </Button>
      ) : (
        <Button variant="ghost" className="h-10 sm:h-9" onClick={onContinue}>
          Skip
        </Button>
      )}
    </StepFooter>
  )
  return (
    <StepFrame
      step="github"
      finished={finished}
      focus={focus}
      title="Connect GitHub"
      lead={
        slug
          ? undefined
          : 'Rook reviews as its own GitHub App, which you own. GitHub creates it for you after you confirm the name.'
      }
      footer={footer}
    >
      {returning.pending ? (
        <p role="status" className="flex items-center gap-2 text-sm">
          <Spinner />
          Connecting your new GitHub App…
        </p>
      ) : slug ? (
        <>
          <Connected>
            Connected as <span className="font-medium">{slug}</span>
          </Connected>
          <p className="text-sm leading-relaxed text-muted-foreground">
            To use a different App, replace it on the Repositories page.
          </p>
        </>
      ) : (
        <CreateApp error={returning.error} onConnected={onContinue} />
      )}
    </StepFrame>
  )
}

function CreateApp({ error, onConnected }: { error?: string; onConnected: () => void }) {
  const defaults = useQuery(repositoryDefaultsQuery)
  const saveDefaults = useSaveRepositoryDefaults()
  const register = useStartRegistration()
  const [chosen, setChosen] = useState<Posting>()
  const posting = chosen ?? postingOf(defaults.data)
  const [owner, setOwner] = useState('me')
  const [org, setOrg] = useState('')
  const [checked, setChecked] = useState(false)
  const [manual, setManual] = useState(false)
  const manualId = useId()
  const accessId = useId()

  const orgName = org.trim()
  const orgError =
    owner === 'org' && (checked || orgName) && !isGithubLogin(orgName)
      ? 'Use the name from the organization’s GitHub address, like acme-labs.'
      : undefined
  const access = appAccessList({ posting: posting === 'post', webhook: reachable() })
  // New repositories get this choice when the first sync finds them.
  const applyDefaults = async () => {
    await saveDefaults.mutateAsync({
      mode: modeFor(posting),
      summary: defaults.data?.summary ?? 'description',
    })
  }

  const create = () => {
    setChecked(true)
    if (owner === 'org' && !isGithubLogin(orgName)) {
      return
    }
    void applyDefaults().then(() =>
      register.mutate(
        {
          posting: posting === 'post',
          ...(owner === 'org' ? { owner: orgName } : null),
          returnTo: 'welcome',
        },
        { onSuccess: (form) => submitManifest(form) },
      ),
    )
  }
  // After success the browser is on its way to GitHub. Keep the button busy until it leaves.
  const busy = saveDefaults.isPending || register.isPending || register.isSuccess
  const failure = register.isError
    ? errorMessage(register.error)
    : saveDefaults.isError
      ? errorMessage(saveDefaults.error)
      : error

  return (
    <>
      <RadioGroup<Posting>
        aria-label="What Rook does on GitHub"
        value={posting}
        onValueChange={(v) => {
          if (v) {
            setChosen(v)
          }
        }}
        className="grid-cols-1 sm:grid-cols-2"
      >
        <RadioCard
          value="post"
          title="Post reviews"
          description="Comments, a summary and a status check on pull requests"
        />
        <RadioCard
          value="read"
          title="Read only"
          description="Private reviews in Rook. Nothing on GitHub"
        />
      </RadioGroup>
      <div className="grid gap-4 sm:grid-cols-2">
        <SelectField label="Owner" value={owner} options={OWNERS} onValueChange={setOwner} />
        {owner === 'org' && (
          <TextField
            label="Organization"
            name="organization"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="acme-labs"
            maxLength={39}
            value={org}
            onChange={(e) => setOrg(e.target.value)}
            error={orgError}
            hint="You need to be an owner of the organization."
            className="[&_input]:font-mono"
          />
        )}
      </div>
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Button className="h-10 px-4 sm:h-9" disabled={busy} onClick={create}>
            {busy && <Spinner />}
            Create App on GitHub
          </Button>
          <span className="text-[0.82rem] text-muted-foreground">
            You’ll come back here when it’s done.
          </span>
        </div>
        <FormError>{failure}</FormError>
      </div>
      <section aria-labelledby={accessId} className="border-t border-border pt-4">
        <h2 id={accessId} className="text-[0.86rem] font-medium">
          What the App can access
        </h2>
        <dl className="m-0 mt-2 grid gap-1.5 text-[0.84rem]">
          {access.map((row) => (
            <div key={row.name} className="flex flex-wrap justify-between gap-x-4">
              <dt className="text-muted-foreground">{row.name}</dt>
              <dd className="m-0 text-foreground">{row.access}</dd>
            </div>
          ))}
        </dl>
        {posting === 'post' && (
          <p className="mt-2 text-[0.8rem] leading-snug text-muted-foreground">
            GitHub requires write access to code to resolve review threads. Rook never pushes code.
          </p>
        )}
        {!reachable() && (
          <p className="mt-2 text-[0.8rem] leading-snug text-muted-foreground">
            GitHub can’t reach this address, so Rook checks for changes every 30 seconds instead.
          </p>
        )}
      </section>
      <div className="border-t border-border pt-3">
        <Button
          variant="link"
          className="h-9 px-0"
          aria-expanded={manual}
          aria-controls={manualId}
          onClick={() => setManual((open) => !open)}
        >
          I already have an App
        </Button>
        {manual && (
          <div id={manualId} className="mt-3">
            <GithubConnectForm prepare={applyDefaults} onDone={onConnected} />
          </div>
        )}
      </div>
    </>
  )
}
