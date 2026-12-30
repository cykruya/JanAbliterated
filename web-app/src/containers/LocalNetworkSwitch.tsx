import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import {
  allowLocalhost,
  isLocalhostAllowed,
} from '@janhq/tauri-plugin-agent-tools-api'
import { CardItem } from '@/containers/Card'
import { Switch } from '@/components/ui/switch'
import { useChatShell } from '@/hooks/useChatShell'
import { useTranslation } from '@/i18n/react-i18next-compat'

/**
 * Whether commands in the AppContainer reach the user's own network and servers on
 * this computer. Windows has to be told of the latter once, which takes an
 * administrator, and may forget it.
 */
export function LocalNetworkSwitch() {
  const { t } = useTranslation()
  const { allowLocalNetwork, setAllowLocalNetwork } = useChatShell()
  const [isAllowed, setIsAllowed] = useState(true)
  const [isAsking, setIsAsking] = useState(false)

  useEffect(() => {
    if (!IS_WINDOWS) return
    isLocalhostAllowed()
      .then(setIsAllowed)
      .catch((e) => console.warn('[LocalNetworkSwitch]', e))
  }, [])

  const change = async (checked: boolean) => {
    if (!checked || !IS_WINDOWS) return setAllowLocalNetwork(checked)
    setIsAsking(true)
    try {
      const allowed = await allowLocalhost()
      setIsAllowed(allowed)
      if (allowed) setAllowLocalNetwork(true)
      else toast.error(t('settings:shell.localNetworkRefused'))
    } catch (e) {
      toast.error(t('settings:shell.localNetworkRefused'), {
        description: String(e),
      })
    } finally {
      setIsAsking(false)
    }
  }

  return (
    <>
      <CardItem
        title={t('settings:shell.localNetwork')}
        description={t('settings:shell.localNetworkDesc')}
        actions={
          <Switch
            data-testid="shell-local-network"
            aria-label={t('settings:shell.localNetwork')}
            checked={allowLocalNetwork}
            disabled={isAsking}
            onCheckedChange={change}
          />
        }
      />
      {allowLocalNetwork && !isAllowed && (
        <p
          role="alert"
          data-testid="shell-localhost-missing"
          className="text-destructive text-sm"
        >
          {t('settings:shell.localNetworkMissing')}
        </p>
      )}
    </>
  )
}
