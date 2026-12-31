import { createFileRoute } from '@tanstack/react-router'
import { route } from '@/constants/routes'
import HeaderPage from '@/containers/HeaderPage'
import SettingsMenu from '@/containers/SettingsMenu'
import { Card, CardItem } from '@/containers/Card'
import { Switch } from '@/components/ui/switch'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { SecretInput } from '@/components/ui/secret-input'
import { ChevronsUpDown } from 'lucide-react'
import { useState } from 'react'
import { AskFirstSwitch } from '@/containers/AskFirstSwitch'
import { LimitInput } from '@/containers/LimitInput'
import {
  DEFAULT_USER_AGENT,
  DEFAULT_WEB_LIMITS,
  useWebSearchConfig,
  webSearchSettled,
  type SearchEngineConfig,
} from '@/hooks/useWebSearchConfig'
import presets from '@/constants/webSearchPresets.json'
import { webSearch, type SearchResult } from '@janhq/tauri-plugin-websearch-api'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const Route = createFileRoute(route.settings.web_search as any)({
  component: WebSearchContent,
})

type TextField = Exclude<keyof SearchEngineConfig, 'method' | 'format'>

const LIMITS = [
  'timeoutSeconds',
  'defaultResults',
  'mostResults',
  'snippetCharacters',
  'pageMegabytes',
] as const
const METHODS = ['GET', 'POST'] as const
const FORMATS = ['json', 'html', 'xml', 'regex'] as const

const FORMAT_LABELS: Record<SearchEngineConfig['format'], string> = {
  json: 'JSON',
  html: 'HTML',
  xml: 'XML / RSS',
  regex: 'RegExp',
}

/** What a locator looks like in each format. */
const EXAMPLES: Record<
  SearchEngineConfig['format'],
  Partial<Record<TextField, string>>
> = {
  json: {
    results: 'data.items',
    title: 'title',
    link: 'url',
    snippet: 'description||snippets.0',
    date: 'published',
  },
  html: {
    results: 'div.result',
    title: 'h2 a',
    link: 'h2 a@href',
    snippet: 'p.snippet',
    date: 'time@datetime',
  },
  xml: {
    results: 'item',
    title: 'title',
    link: 'link',
    snippet: 'description',
    date: 'pubDate',
  },
  regex: {
    results: 'Title: (?<title>.*)\\nURL: (?<url>.*)\\n(?<text>.*)',
    title: 'title',
    link: 'url',
    snippet: 'text',
    date: 'date',
  },
}

function Choice<T extends string>({
  testId,
  value,
  options,
  label = (option) => option,
  onChange,
}: {
  testId: string
  value: T
  options: readonly T[]
  label?: (option: T) => string
  onChange: (value: T) => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          data-testid={testId}
          variant="outline"
          size="sm"
          className="justify-between gap-2"
        >
          <span className="truncate">{label(value)}</span>
          <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground ml-2" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        {options.map((option) => (
          <DropdownMenuItem key={option} onSelect={() => onChange(option)}>
            {label(option)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function WebSearchContent() {
  const { t } = useTranslation()
  const {
    webSearchEnabled,
    engine,
    apiKey,
    setWebSearchEnabled,
    updateEngine,
    setApiKey,
    limits,
    setLimits,
    userAgent,
    setUserAgent,
  } = useWebSearchConfig()

  // A preset is a shortcut for typing: it writes into the same fields the user
  // edits by hand, and nothing remembers that it was used.
  const applyPreset = (preset: (typeof presets)[number]) => {
    updateEngine(preset.config as SearchEngineConfig)
    // The key was for the engine that was there before.
    setApiKey('')
  }

  const text = (field: TextField, multiline = false) => {
    const Control = multiline ? Textarea : Input
    return (
      <CardItem
        title={t(`settings:webSearch.${field}`)}
        className="block"
        description={
          <div className="space-y-2">
            <p>{t(`settings:webSearch.${field}Desc`)}</p>
            <Control
              data-testid={`web-search-${field}`}
              aria-label={t(`settings:webSearch.${field}`)}
              className="w-full font-mono text-xs md:text-xs"
              spellCheck={false}
              placeholder={EXAMPLES[engine.format][field]}
              value={engine[field]}
              onChange={(
                e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>
              ) => updateEngine({ [field]: e.target.value })}
            />
          </div>
        }
      />
    )
  }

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
            <Card
              header={
                <div className="flex items-center justify-between">
                  <h1 className="text-foreground font-studio font-medium text-base mb-2">
                    {t('settings:webSearch.heading')}
                  </h1>
                  <Switch
                    data-testid="web-search-enabled"
                    checked={webSearchEnabled}
                    onCheckedChange={setWebSearchEnabled}
                  />
                </div>
              }
            >
              <CardItem
                title={t('settings:webSearch.enable')}
                description={t('settings:webSearch.enableDesc')}
              />
              <AskFirstSwitch tool="web_search" />
              <AskFirstSwitch tool="web_fetch" />
              <CardItem
                title={t('settings:webSearch.preset')}
                description={t('settings:webSearch.presetDesc')}
                actions={
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        data-testid="web-search-preset"
                        variant="outline"
                        size="sm"
                        className="justify-between gap-2"
                      >
                        {t('provider:fillFromPreset')}
                        <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground ml-2" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-44">
                      {presets.map((preset) => (
                        <DropdownMenuItem
                          key={preset.name}
                          onSelect={() => applyPreset(preset)}
                        >
                          {preset.name}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                }
              />
            </Card>

            <Card title={t('settings:webSearch.request')}>
              {text('url')}
              <CardItem
                title={t('settings:webSearch.method')}
                actions={
                  <Choice
                    testId="web-search-method"
                    value={engine.method}
                    options={METHODS}
                    onChange={(method) => updateEngine({ method })}
                  />
                }
              />
              {text('headers', true)}
              {engine.method === 'POST' && text('body', true)}
              <CardItem
                title={t('settings:webSearch.apiKey')}
                className="block"
                description={
                  <div className="space-y-2">
                    <p>{t('settings:webSearch.apiKeyDesc')}</p>
                    <SecretInput
                      data-testid="web-search-api-key"
                      aria-label={t('settings:webSearch.apiKey')}
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                    />
                  </div>
                }
              />
            </Card>

            <Card title={t('settings:webSearch.response')}>
              <CardItem
                title={t('settings:webSearch.format')}
                description={t(`settings:webSearch.formatDesc.${engine.format}`)}
                actions={
                  <Choice
                    testId="web-search-format"
                    value={engine.format}
                    options={FORMATS}
                    label={(format) => FORMAT_LABELS[format]}
                    onChange={(format) => updateEngine({ format })}
                  />
                }
              />
              {text('payload')}
              {text('results', engine.format === 'regex')}
              {text('title')}
              {text('link')}
              {text('snippet')}
              {text('date')}
            </Card>

            <Card title={t('settings:webSearch.limits')}>
              {LIMITS.map((limit) => (
                <CardItem
                  key={limit}
                  title={t(`settings:webSearch.${limit}`)}
                  description={t(`settings:webSearch.${limit}Desc`)}
                  actions={
                    <LimitInput
                      aria-label={t(`settings:webSearch.${limit}`)}
                      data-testid={`web-search-${limit}`}
                      value={limits[limit]}
                      defaultValue={DEFAULT_WEB_LIMITS[limit]}
                      onChange={(value) => setLimits({ [limit]: value })}
                    />
                  }
                />
              ))}
              <CardItem
                title={t('settings:webSearch.userAgent')}
                className="block"
                description={
                  <div className="space-y-2">
                    <p>{t('settings:webSearch.userAgentDesc')}</p>
                    <Input
                      data-testid="web-search-userAgent"
                      aria-label={t('settings:webSearch.userAgent')}
                      className="w-full font-mono text-xs md:text-xs"
                      spellCheck={false}
                      placeholder={DEFAULT_USER_AGENT}
                      value={userAgent}
                      onChange={(e) => setUserAgent(e.target.value)}
                    />
                  </div>
                }
              />
            </Card>

            <TestSearch disabled={!engine.url.trim()} />
          </div>
        </div>
      </div>
    </div>
  )
}

/** Runs a real search, so a hand-written engine can be checked as it is made. */
function TestSearch({ disabled }: { disabled: boolean }) {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [results, setResults] = useState<SearchResult[]>()

  const run = async () => {
    setBusy(true)
    setError('')
    setResults(undefined)
    try {
      await webSearchSettled()
      setResults(await webSearch(query))
    } catch (e) {
      setError((e as { message?: string })?.message ?? String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card title={t('settings:webSearch.test')}>
      <CardItem
        className="block"
        description={
          <div className="space-y-2">
            <p>{t('settings:webSearch.testDesc')}</p>
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault()
                void run()
              }}
            >
              <Input
                data-testid="web-search-test-query"
                aria-label={t('settings:webSearch.test')}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <Button
                data-testid="web-search-test-run"
                type="submit"
                variant="outline"
                size="sm"
                disabled={disabled || busy || !query.trim()}
              >
                {t('settings:webSearch.testRun')}
              </Button>
            </form>
            {error && (
              <p
                data-testid="web-search-test-error"
                className="text-destructive whitespace-pre-wrap wrap-anywhere"
              >
                {error}
              </p>
            )}
            {results?.length === 0 && (
              <p>{t('settings:webSearch.testEmpty')}</p>
            )}
            {!!results?.length && (
              <ol className="space-y-2" data-testid="web-search-test-results">
                {results.map((result, i) => (
                  <li key={i} className="wrap-anywhere">
                    <p className="font-medium text-foreground">
                      {result.title || '—'}
                    </p>
                    <p className="text-xs">{result.url}</p>
                    <p className="text-xs line-clamp-3">{result.snippet}</p>
                  </li>
                ))}
              </ol>
            )}
          </div>
        }
      />
    </Card>
  )
}
