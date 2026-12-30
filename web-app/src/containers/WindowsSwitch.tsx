import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import {
  allowGit,
  allowLocalhost,
  isGitAllowed,
  isLocalhostAllowed,
} from '@janhq/tauri-plugin-agent-tools-api'
import { CardItem } from '@/containers/Card'
import { Switch } from '@/components/ui/switch'
import { useChatShell } from '@/hooks/useChatShell'
import { useTranslation } from '@/i18n/react-i18next-compat'

type WindowsSwitchProps = {
  /** The texts under `settings:shell`, and the test ids. */
  text: string
  id: string
  checked: boolean
  onChange: (checked: boolean) => void
  isAllowed: () => Promise<boolean>
  allow: () => Promise<boolean>
}

/**
 * Something for the commands in the AppContainer that Windows has to be told of as
 * well. That takes an administrator, and Windows may forget it.
 */
function WindowsSwitch({
  text,
  id,
  checked,
  onChange,
  isAllowed,
  allow,
}: WindowsSwitchProps) {
  const { t } = useTranslation()
  const [allowed, setAllowed] = useState(true)
  const [isAsking, setIsAsking] = useState(false)

  useEffect(() => {
    if (!IS_WINDOWS) return
    isAllowed()
      .then(setAllowed)
      .catch((e) => console.warn('[WindowsSwitch]', e))
  }, [isAllowed])

  const change = async (wanted: boolean) => {
    if (!wanted || !IS_WINDOWS) return onChange(wanted)
    setIsAsking(true)
    try {
      const allowed = await allow()
      setAllowed(allowed)
      if (allowed) onChange(true)
      else toast.error(t('settings:shell.refused'))
    } catch (e) {
      toast.error(t('settings:shell.refused'), { description: String(e) })
    } finally {
      setIsAsking(false)
    }
  }

  return (
    <>
      <CardItem
        title={t(`settings:shell.${text}`)}
        description={t(`settings:shell.${text}Desc`)}
        actions={
          <Switch
            data-testid={`shell-${id}`}
            aria-label={t(`settings:shell.${text}`)}
            checked={checked}
            disabled={isAsking}
            onCheckedChange={change}
          />
        }
      />
      {checked && !allowed && (
        <p
          role="alert"
          data-testid={`shell-${id}-missing`}
          className="text-destructive text-sm"
        >
          {t(`settings:shell.${text}Missing`)}
        </p>
      )}
    </>
  )
}

/** Whether they reach the user's own network and servers on this computer. */
export function LocalNetworkSwitch() {
  const { allowLocalNetwork, setAllowLocalNetwork } = useChatShell()
  return (
    <WindowsSwitch
      text="localNetwork"
      id="local-network"
      checked={allowLocalNetwork}
      onChange={setAllowLocalNetwork}
      isAllowed={isLocalhostAllowed}
      allow={allowLocalhost}
    />
  )
}

/** Whether Git works there. It needs two devices that Windows keeps from them. */
export function GitSwitch() {
  const { allowGit: checked, setAllowGit } = useChatShell()
  return (
    <WindowsSwitch
      text="git"
      id="git"
      checked={checked}
      onChange={setAllowGit}
      isAllowed={isGitAllowed}
      allow={allowGit}
    />
  )
}
