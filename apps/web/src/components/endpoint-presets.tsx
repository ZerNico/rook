import { MODEL_PRESETS } from '../lib/setup'
import type { PresetId } from '../lib/setup'
import { cn } from '../lib/utils'

export const ENDPOINT_PRESETS: ReadonlyArray<{ id: PresetId; label: string; url: string }> = [
  ...MODEL_PRESETS,
  { id: 'other', label: 'Other', url: '' },
]

/** Common endpoints as toggle buttons. Used by the setup wizard and the provider editor. */
export function EndpointPresets({
  selected,
  onChoose,
}: {
  selected: PresetId | undefined
  onChoose: (id: PresetId) => void
}) {
  return (
    <div role="group" aria-label="Endpoint presets" className="flex flex-wrap gap-1.5">
      {ENDPOINT_PRESETS.map((p) => (
        <button
          key={p.id}
          type="button"
          aria-pressed={selected === p.id}
          onClick={() => onChoose(p.id)}
          className={cn(
            'h-8 rounded-full border px-3 text-[0.82rem] transition-colors outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 motion-reduce:transition-none',
            selected === p.id
              ? 'border-primary text-foreground'
              : 'border-border text-muted-foreground hover:border-muted-foreground/50 hover:text-foreground',
          )}
        >
          {p.label}
        </button>
      ))}
    </div>
  )
}
