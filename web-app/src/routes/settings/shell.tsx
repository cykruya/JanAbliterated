import { useRef, useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { IconAlertTriangle } from '@tabler/icons-react'
import { route } from '@/constants/routes'
import HeaderPage from '@/containers/HeaderPage'
import SettingsMenu from '@/containers/SettingsMenu'
import { Card, CardItem } from '@/containers/Card'
import { AskFirstSwitch } from '@/containers/AskFirstSwitch'
import { GitSwitch, LocalNetworkSwitch } from '@/containers/WindowsSwitch'
import { ShellLimitSettings } from '@/containers/ShellLimitSettings'
import { TerminalSettings } from '@/containers/TerminalSettings'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { DEFAULT_SANDBOX_VARIABLES } from '@/constants/shell'
import { useTranslation } from '@/i18n/react-i18next-compat'
import {
  isUnconfined,
  SHELL_MODES,
  useChatShell,
  type ShellMode,
  type UnconfinedMode,
} from '@/hooks/useChatShell'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const Route = createFileRoute(route.settings.shell as any)({
  component: ShellContent,
})

/** What only Windows has: UAC and TrustedInstaller. */
const WINDOWS_ONLY: ShellMode[] = ['administrator', 'trustedinstaller']

function ShellContent() {
  const { t } = useTranslation()
  const {
    mode,
    setMode,
    allowNetwork,
    setAllowNetwork,
    variables,
    setVariables,
  } = useChatShell()
  const [asking, setAsking] = useState<UnconfinedMode>()
  const modes = (Object.keys(SHELL_MODES) as ShellMode[]).filter(
    (m) => IS_WINDOWS || !WINDOWS_ONLY.includes(m)
  )

  // The radio button moves only once the user has confirmed.
  const choose = (next: ShellMode) =>
    isUnconfined(next) ? setAsking(next) : setMode(next)

  return (
    <div className="flex flex-col h-svh w-full">
      <HeaderPage>
        <div className="flex items-center gap-2 w-full">
          <span className="font-medium text-base font-studio">
            {t('common:settings')}
          </span>
        </div>
      </HeaderPage>
      <div className="flex h-[calc(100%-60px)]">
        <SettingsMenu />
        <div className="p-4 pt-0 w-full overflow-y-auto">
          <div className="flex flex-col justify-between gap-4 gap-y-3 w-full">
            <Card title={t('common:shell')}>
              <p className="mb-4">{t('settings:shell.description')}</p>
              <RadioGroup
                aria-label={t('common:shell')}
                value={mode}
                onValueChange={(value) => choose(value as ShellMode)}
              >
                {modes.map((m) => (
                  <div key={m} className="flex items-start gap-3">
                    <RadioGroupItem
                      id={`shell-mode-${m}`}
                      data-testid={`shell-mode-${m}`}
                      value={m}
                      className="mt-0.5"
                    />
                    <label
                      htmlFor={`shell-mode-${m}`}
                      className="space-y-1 cursor-pointer"
                    >
                      <span className="flex items-center gap-1.5 font-medium text-foreground">
                        {SHELL_MODES[m]}
                        {isUnconfined(m) && (
                          <IconAlertTriangle
                            size={16}
                            className="shrink-0 text-amber-600 dark:text-amber-400"
                          />
                        )}
                      </span>
                      <span className="block leading-normal">
                        {t(`settings:shell.modes.${m}`)}
                      </span>
                    </label>
                  </div>
                ))}
              </RadioGroup>
              {mode === 'appcontainer' && (
                <div className="mt-4">
                  <CardItem
                    title={t('settings:shell.network')}
                    description={t('settings:shell.networkDesc')}
                    actions={
                      <Switch
                        data-testid="shell-network"
                        aria-label={t('settings:shell.network')}
                        checked={allowNetwork}
                        onCheckedChange={setAllowNetwork}
                      />
                    }
                  />
                  <LocalNetworkSwitch />
                  <GitSwitch />
                  <AskFirstSwitch tool="shell" />
                  <CardItem
                    title={t('settings:shell.variables')}
                    className="block"
                    description={
                      <div className="space-y-2">
                        <p>{t('settings:shell.variablesDesc')}</p>
                        <Textarea
                          data-testid="shell-variables"
                          aria-label={t('settings:shell.variables')}
                          className="w-full font-mono text-xs md:text-xs"
                          spellCheck={false}
                          placeholder={DEFAULT_SANDBOX_VARIABLES}
                          value={variables}
                          onChange={(e) => setVariables(e.target.value)}
                        />
                      </div>
                    }
                  />
                </div>
              )}
              {isUnconfined(mode) && (
                <div
                  role="alert"
                  data-testid="shell-warning"
                  className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 p-3"
                >
                  <Warning mode={mode} />
                </div>
              )}
            </Card>
            {IS_WINDOWS && <TerminalSettings />}
            <ShellLimitSettings />
          </div>
        </div>
      </div>
      <ConfirmMode
        mode={asking}
        onClose={() => setAsking(undefined)}
        onConfirm={setMode}
      />
    </div>
  )
}

function Warning({ mode }: { mode: UnconfinedMode }) {
  const { t } = useTranslation()
  return (
    <div className="flex items-start gap-2 text-foreground">
      <IconAlertTriangle size={18} className="mt-0.5 shrink-0 text-destructive" />
      <div className="space-y-2 leading-normal">
        <p className="font-medium">{t(`settings:shell.warnings.${mode}`)}</p>
        <p>{t('settings:shell.advice')}</p>
      </div>
    </div>
  )
}

function ConfirmMode({
  mode,
  onClose,
  onConfirm,
}: {
  mode?: UnconfinedMode
  onClose: () => void
  onConfirm: (mode: UnconfinedMode) => void
}) {
  const { t } = useTranslation()
  const cancel = useRef<HTMLButtonElement>(null)
  // Still drawn while the dialog fades out.
  const shown = useRef<UnconfinedMode>('unrestricted')
  if (mode) shown.current = mode
  const name = SHELL_MODES[shown.current]

  return (
    <Dialog open={!!mode} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        data-testid="shell-confirm"
        className="sm:max-w-[480px] max-w-[90vw]"
        onOpenAutoFocus={(e) => {
          // So that Enter does not switch.
          e.preventDefault()
          cancel.current?.focus()
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {t('settings:shell.confirmTitle', { mode: name })}
          </DialogTitle>
          <DialogDescription asChild>
            <div className="pt-2 text-left">
              <Warning mode={shown.current} />
            </div>
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild>
            <Button ref={cancel} variant="outline" size="sm">
              {t('common:cancel')}
            </Button>
          </DialogClose>
          <Button
            data-testid="shell-confirm-switch"
            variant="destructive"
            size="sm"
            onClick={() => {
              if (mode) onConfirm(mode)
              onClose()
            }}
          >
            {t('settings:shell.confirm', { mode: name })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
