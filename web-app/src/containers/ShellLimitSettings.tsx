import type { ShellLimits } from '@janhq/tauri-plugin-agent-tools-api'
import { Card, CardItem } from '@/containers/Card'
import { LimitInput } from '@/containers/LimitInput'
import { DEFAULT_SHELL_LIMITS } from '@/constants/shell'
import { useChatShell } from '@/hooks/useChatShell'
import { useTranslation } from '@/i18n/react-i18next-compat'

/** The fields, and which text says what they are for. */
const FIELDS: [keyof ShellLimits, string][] = [
  ['mostShells', 'mostShellsDesc'],
  ['waitSeconds', 'waitSecondsDesc'],
  ['outputLines', 'outputDesc'],
  ['outputKilobytes', 'outputDesc'],
  ['startSeconds', 'startSecondsDesc'],
  ['terminatorMilliseconds', 'terminatorMillisecondsDesc'],
  ['endMilliseconds', 'endMillisecondsDesc'],
]

/** How many shells a chat may have, how long to wait for them, and how much of their output counts. */
export function ShellLimitSettings() {
  const { t } = useTranslation()
  const { limits, setLimits } = useChatShell()

  return (
    <Card title={t('settings:shell.limits')}>
      <p className="mb-4">{t('settings:shell.limitsDesc')}</p>
      {FIELDS.map(([name, description]) => (
        <CardItem
          key={name}
          title={t(`settings:shell.${name}`)}
          description={t(`settings:shell.${description}`)}
          actions={
            <LimitInput
              aria-label={t(`settings:shell.${name}`)}
              data-testid={`shell-${name}`}
              value={limits[name]}
              defaultValue={DEFAULT_SHELL_LIMITS[name]}
              onChange={(value) => setLimits({ [name]: value })}
            />
          }
        />
      ))}
    </Card>
  )
}
