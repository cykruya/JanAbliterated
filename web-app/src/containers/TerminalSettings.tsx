import { useEffect, useRef, useState } from 'react'
import { ChevronsUpDown } from 'lucide-react'
import {
  checkShell,
  type ShellCheck,
  type Terminal,
} from '@janhq/tauri-plugin-agent-tools-api'
import { Card, CardItem } from '@/containers/Card'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { isSameTerminal, SHELL_PRESETS } from '@/constants/shell'
import { useChatShell } from '@/hooks/useChatShell'
import { useServiceHub } from '@/hooks/useServiceHub'

type Field = keyof Terminal
type Control = HTMLInputElement | HTMLTextAreaElement

/** The fields as they are called everywhere, in every language. */
const FIELDS: Record<Field, { label: string; lines?: number }> = {
  shell: { label: 'Shell' },
  parameters: { label: 'Parameters' },
  initialize: { label: 'Initialize', lines: 1 },
  prefix: { label: 'Prefix', lines: 1 },
  postfix: { label: 'Postfix', lines: 3 },
  terminator: { label: 'Terminator' },
  interrupt: { label: 'On Ctrl+C', lines: 1 },
}

/** How the shell of the chats is started and talked to. */
export function TerminalSettings() {
  const { t } = useTranslation()
  const { mode, terminal, setTerminal, omitCr, setOmitCr } = useChatShell()
  const { check, checked } = useShellCheck(terminal)
  const controls = useRef<Partial<Record<Field, Control | null>>>({})
  const [last, setLast] = useState<Field>('postfix')
  const [showMacros, setShowMacros] = useState(false)

  const preset = SHELL_PRESETS.find((p) => isSameTerminal(p.terminal, terminal))
  const problem = !check
    ? undefined
    : !check.path
      ? 'notFound'
      : mode === 'appcontainer' && !check.runsInContainer
        ? 'notInContainer'
        : undefined

  /** Puts a macro where the cursor is, or was, in the field used last. */
  const insert = (macro: string) => {
    const control = controls.current[last]
    if (!control) return
    const start = control.selectionStart ?? control.value.length
    const end = control.selectionEnd ?? start
    setTerminal({
      [last]: control.value.slice(0, start) + macro + control.value.slice(end),
    })
    // Once the new text is in there.
    requestAnimationFrame(() => {
      control.focus()
      control.setSelectionRange(start + macro.length, start + macro.length)
    })
  }

  const field = (name: Field) => {
    const { label, lines } = FIELDS[name]
    const value = terminal[name]
    const evaluated = check?.evaluated[name]
    // One more for the scroll bar.
    const rows = Math.min(Math.max(value.split('\n').length, lines ?? 1) + 1, 12)
    const props = {
      'id': `shell-${name}`,
      'data-testid': `shell-${name}`,
      'aria-label': label,
      value,
      'className': 'w-full font-mono text-xs md:text-xs text-foreground',
      'autoComplete': 'off',
      'autoCorrect': 'off',
      'autoCapitalize': 'off',
      'spellCheck': false,
      'onFocus': () => setLast(name),
      'onChange': (e: React.ChangeEvent<Control>) =>
        setTerminal({ [name]: e.target.value }),
    }
    return (
      <CardItem
        key={name}
        title={label}
        className="block"
        description={
          <div className="space-y-2">
            <p>{t(`settings:shell.${name}Desc`)}</p>
            {lines ? (
              <Textarea
                {...props}
                ref={(control) => {
                  controls.current[name] = control
                }}
                wrap="off"
                minRows={rows}
                maxRows={rows}
                className={`${props.className} min-h-0 overflow-auto`}
              />
            ) : (
              <Input
                {...props}
                ref={(control) => {
                  controls.current[name] = control
                }}
              />
            )}
            {/* As in the project settings of Visual Studio. */}
            {evaluated !== checked?.[name] && (
              <div className="space-y-1 text-xs">
                <p>{t('settings:shell.evaluated')}</p>
                <pre
                  data-testid={`shell-${name}-evaluated`}
                  className="max-h-40 overflow-auto rounded-md border border-border/40 bg-secondary/50 px-3 py-2 font-mono"
                >
                  {evaluated}
                </pre>
              </div>
            )}
            {name === 'shell' && (
              <p
                role="status"
                data-testid="shell-status"
                className="min-h-5 break-all"
              >
                {problem ? (
                  <span className="text-destructive">
                    {t(`settings:shell.${problem}`)}
                  </span>
                ) : (
                  check?.path
                )}
              </p>
            )}
          </div>
        }
      />
    )
  }

  return (
    <Card title={t('settings:shell.program')}>
      <CardItem
        title={t('settings:shell.presets')}
        description={t('settings:shell.programDesc')}
        actions={
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                data-testid="shell-presets"
                variant="outline"
                size="sm"
                className="min-w-44 justify-between"
              >
                {preset?.name ?? t('settings:shell.custom')}
                <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground ml-2" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              {/* It writes into the same fields the user edits by hand, and nothing
                  remembers that it was used. */}
              {SHELL_PRESETS.map(({ id, name, terminal }) => (
                <DropdownMenuItem key={id} onSelect={() => setTerminal(terminal)}>
                  {name}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        }
      />
      {(Object.keys(FIELDS) as Field[]).map(field)}
      <CardItem
        title={t('settings:shell.omitCr')}
        description={t('settings:shell.omitCrDesc')}
        actions={
          <Switch
            data-testid="shell-omit-cr"
            aria-label={t('settings:shell.omitCr')}
            checked={omitCr}
            onCheckedChange={setOmitCr}
          />
        }
      />
      <div className="mt-3 space-y-2">
        <Button
          data-testid="shell-macros"
          variant="outline"
          size="sm"
          aria-expanded={showMacros}
          onClick={() => setShowMacros(!showMacros)}
        >
          {t('settings:shell.macros')} {showMacros ? '<<' : '>>'}
        </Button>
        {showMacros && (
          <>
            <p className="leading-normal">{t('settings:shell.macrosDesc')}</p>
            <div className="rounded-md border border-border/40 font-mono text-xs">
              {check?.macros.map(([name, value]) => (
                <button
                  key={name}
                  type="button"
                  data-testid={`shell-macro-${name}`}
                  className="flex w-full gap-4 px-3 py-1.5 text-left hover:bg-secondary"
                  onClick={() => insert(`$(${name})`)}
                >
                  <span className="w-28 shrink-0 text-foreground">{name}</span>
                  <span className="break-all">{value}</span>
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    </Card>
  )
}

/** What the settings, as they were when the user last paused typing, come to. */
function useShellCheck(terminal: Terminal) {
  const serviceHub = useServiceHub()
  const [result, setResult] = useState<{ check?: ShellCheck; checked?: Terminal }>(
    {}
  )
  useEffect(() => {
    let current = true
    const timer = setTimeout(async () => {
      try {
        const folder = await serviceHub.app().getJanDataFolder()
        const check = await checkShell(folder ?? '', terminal)
        if (current) setResult({ check, checked: terminal })
      } catch (e) {
        console.error('Failed to check the shell:', e)
      }
    }, 300)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [serviceHub, terminal])
  return result
}
