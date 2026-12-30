import { useRef } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import ProvidersAvatar from '@/containers/ProvidersAvatar'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { iconFromFile } from '@/lib/providerIcon'

type ProviderIconFieldProps = {
  /** Of the provider: its first letter is there without an icon. */
  name: string
  icon: string | undefined
  onChange: (icon: string) => void
}

/** The icon of a provider, and the buttons that choose another one or take it away. */
export function ProviderIconField({
  name,
  icon,
  onChange,
}: ProviderIconFieldProps) {
  const { t } = useTranslation()
  const input = useRef<HTMLInputElement>(null)

  const choose = async (file: File | undefined) => {
    if (!file) return
    try {
      onChange(await iconFromFile(file))
    } catch {
      toast.error(t('provider:invalidIcon', { name: file.name }))
    }
  }

  return (
    <div className="flex items-center gap-2">
      <div
        data-testid="provider-icon"
        className="flex size-8 shrink-0 items-center justify-center rounded-md border border-input"
      >
        <ProvidersAvatar provider={{ provider: name, icon }} />
      </div>
      <input
        ref={input}
        data-testid="provider-icon-input"
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          void choose(e.target.files?.[0])
          // The same file can be chosen again.
          e.target.value = ''
        }}
      />
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => input.current?.click()}
      >
        {t('provider:chooseIcon')}
      </Button>
      {icon && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => onChange('')}
        >
          {t('provider:removeIcon')}
        </Button>
      )}
    </div>
  )
}
