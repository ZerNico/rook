import { MonitorIcon, MoonIcon, SunIcon } from 'lucide-react'
import { Button } from './ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'
import { cycleTheme, useThemePref } from '../lib/theme'

export function ThemeButton() {
  const pref = useThemePref()
  const label = pref === 'dark' ? 'Dark' : pref === 'light' ? 'Light' : 'System'
  const icon =
    pref === 'dark' ? (
      <MoonIcon aria-hidden />
    ) : pref === 'light' ? (
      <SunIcon aria-hidden />
    ) : (
      <MonitorIcon aria-hidden />
    )
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={cycleTheme}
            aria-label={`Theme: ${label}. Switch theme`}
          />
        }
      >
        {icon}
      </TooltipTrigger>
      <TooltipContent>Theme: {label}</TooltipContent>
    </Tooltip>
  )
}
