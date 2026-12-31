import { CardItem } from '@/containers/Card'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { DEFAULT_REASONING_TAGS, extraFields } from '@/lib/providerRequest'

type Props = {
  request?: ProviderRequestOptions
  onChange: (request: ProviderRequestOptions) => void
}

/** What there is to set for the requests to a provider. An empty field stands for the default. */
export function ProviderRequestFields({ request = {}, onChange }: Props) {
  const { t } = useTranslation()
  const set = (values: ProviderRequestOptions) =>
    onChange({ ...request, ...values })
  const text = (name: string) => ({
    title: t(`provider:request.${name}`),
    description: t(`provider:request.${name}Desc`),
  })
  const number = (name: 'retries' | 'default_max_tokens', least: number) => (
    <CardItem
      {...text(name)}
      actions={
        <Input
          type="number"
          className="w-28"
          min={least}
          aria-label={t(`provider:request.${name}`)}
          data-testid={`provider-${name}`}
          value={request[name] ?? ''}
          placeholder={t('provider:request.default')}
          onKeyDown={(event) => event.stopPropagation()}
          onChange={({ target }) =>
            set({
              [name]:
                /^\d+$/.test(target.value) && Number(target.value) >= least
                  ? Number(target.value)
                  : undefined,
            })
          }
        />
      }
    />
  )
  const isWrong = !extraFields(request)

  return (
    <>
      {number('retries', 0)}
      {number('default_max_tokens', 1)}
      <CardItem
        {...text('reasoning_tags')}
        actions={
          <Input
            className="w-40"
            aria-label={t('provider:request.reasoning_tags')}
            data-testid="provider-reasoning_tags"
            value={request.reasoning_tags ?? DEFAULT_REASONING_TAGS}
            onKeyDown={(event) => event.stopPropagation()}
            onChange={({ target }) =>
              set({
                reasoning_tags:
                  target.value === DEFAULT_REASONING_TAGS
                    ? undefined
                    : target.value,
              })
            }
          />
        }
      />
      <CardItem
        {...text('resend_without_reasoning')}
        actions={
          <Switch
            aria-label={t('provider:request.resend_without_reasoning')}
            data-testid="provider-resend_without_reasoning"
            checked={request.resend_without_reasoning !== false}
            onCheckedChange={(resend) =>
              set({ resend_without_reasoning: resend ? undefined : false })
            }
          />
        }
      />
      <CardItem
        {...text('extra_fields')}
        column
        actions={
          <div className="w-full">
            <Textarea
              className="font-mono"
              aria-label={t('provider:request.extra_fields')}
              aria-invalid={isWrong}
              data-testid="provider-extra_fields"
              spellCheck={false}
              placeholder={'{ "service_tier": "flex" }'}
              value={request.extra_fields ?? ''}
              onKeyDown={(event) => event.stopPropagation()}
              onChange={({ target }) =>
                set({ extra_fields: target.value || undefined })
              }
            />
            {isWrong && (
              <p role="alert" className="mt-1 text-xs text-destructive">
                {t('provider:request.noObject')}
              </p>
            )}
          </div>
        }
      />
    </>
  )
}
