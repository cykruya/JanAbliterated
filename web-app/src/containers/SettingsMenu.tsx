import { Link } from '@tanstack/react-router'
import { route } from '@/constants/routes'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { useState, useEffect, useCallback } from 'react'
import {
  IconAdjustmentsHorizontal,
  IconCircles,
  IconChevronDown,
  IconChevronRight,
  IconCommand,
  IconFeather,
  IconPalette,
  IconPlus,
  IconTopologyStar3,
  IconCpu,
  IconWorld,
  IconTerminal2,
  IconMessage2Cog,
  IconWorldSearch,
  IconBookmark,
  IconPaperclip,
} from '@tabler/icons-react'
import { useMatches, useNavigate } from '@tanstack/react-router'
import { cn } from '@/lib/utils'

import { useModelProvider } from '@/hooks/useModelProvider'
import { getProviderTitle, isLocalProvider } from '@/lib/utils'
import ProvidersAvatar from '@/containers/ProvidersAvatar'
import { AddProviderDialog } from '@/containers/dialogs'
import { createRemoteProvider } from '@/constants/providers'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'

const SettingsMenu = () => {
  const { t } = useTranslation()
  const [expandedProviders, setExpandedProviders] = useState(true)

  const matches = useMatches()
  const navigate = useNavigate()

  const { providers, addProvider } = useModelProvider()

  const createProvider = useCallback(
    (
      name: string,
      baseUrl: string,
      apiKey: string,
      apiType: ProviderApiType,
      icon: string
    ) => {
      if (
        providers.some((e) => e.provider.toLowerCase() === name.toLowerCase())
      ) {
        toast.error(t('provider:providerAlreadyExists', { name }))
        return
      }
      addProvider(createRemoteProvider(name, baseUrl, apiKey, apiType, icon))
      setTimeout(() => {
        navigate({
          to: route.settings.providers,
          params: { providerName: name },
        })
      }, 0)
    },
    [providers, addProvider, t, navigate]
  )

  // The engine is a part of the app, and not one of the servers the user has added.
  const engines = providers.filter((p) => isLocalProvider(p.provider))
  const servers = providers.filter((p) => !isLocalProvider(p.provider))
  const activeServers = servers.filter((provider) => provider.active)
  const hiddenServers = servers.filter((provider) => !provider.active)

  const renderProvider = (provider: ProviderObject) => {
    const isRouteActive = matches.some(
      (match) =>
        match.routeId === '/settings/providers/$providerName' &&
        'providerName' in match.params &&
        match.params.providerName === provider.provider
    )
    return (
      <div
        key={provider.provider}
        className={cn(
          'flex px-2 items-center gap-1.5 cursor-pointer hover:bg-secondary/60 py-1 w-full rounded-sm',
          provider.active ? 'text-foreground' : 'text-muted-foreground',
          isRouteActive && 'bg-secondary'
        )}
        onClick={() =>
          navigate({
            to: route.settings.providers,
            params: { providerName: provider.provider },
          })
        }
      >
        <ProvidersAvatar provider={provider} />
        <div className="truncate flex-1">
          <span>{getProviderTitle(provider.provider)}</span>
        </div>
      </div>
    )
  }

  // Check if current route has a providerName parameter and expand providers submenu
  useEffect(() => {
    const hasProviderName = matches.some(
      (match) =>
        match.routeId === '/settings/providers/$providerName' &&
        'providerName' in match.params
    )
    const isProvidersRoute = matches.some(
      (match) => match.routeId === '/settings/providers/'
    )
    if (hasProviderName || isProvidersRoute) {
      setExpandedProviders(true)
    }
  }, [matches])

  const coreSettings = [
    {
      title: 'common:general',
      route: route.settings.general,
      icon: IconAdjustmentsHorizontal,
    },
    // "Appearance" is implemented by the existing Interface settings route.
    {
      title: 'common:appearance',
      route: route.settings.interface,
      icon: IconPalette,
    },
    { title: 'common:assistants', route: route.settings.assistant, icon: IconFeather },
    {
      title: 'common:attachments',
      route: route.settings.attachments,
      icon: IconPaperclip,
    },
    {
      title: 'common:local_api_server',
      route: route.settings.local_api_server,
      icon: IconCircles,
    },
    {
      title: 'common:https_proxy',
      route: route.settings.https_proxy,
      icon: IconWorld,
    },
    {
      title: 'common:web_search',
      route: route.settings.web_search,
      icon: IconWorldSearch,
    },
    {
      title: 'common:shell',
      route: route.settings.shell,
      icon: IconTerminal2,
    },
    {
      title: 'common:prompts',
      route: route.settings.prompts,
      icon: IconMessage2Cog,
    },
    {
      title: 'common:memories',
      route: route.settings.memories,
      icon: IconBookmark,
    },
    {
      title: 'common:keyboardShortcuts',
      route: route.settings.shortcuts,
      icon: IconCommand,
    },
    {
      title: 'common:hardware',
      route: route.settings.hardware,
      hasSubMenu: false,
      isEnabled: true,
      icon: IconCpu,
    },
  ]

  const integrationSettings = [
    {
      title: 'common:mcp-servers',
      route: route.settings.mcp_servers,
      icon: IconTopologyStar3,
    },
  ]

  return (
    <>
      <div className="h-full w-58 shrink-0 px-1.5 flex overflow-auto">
        <div className="flex flex-col gap-1 w-full font-medium">
          {/* Core settings */}
          {coreSettings.map((menu) => (
            <div key={menu.title}>
              <Link
                to={menu.route}
                className="block px-2 gap-1.5 cursor-pointer hover:dark:bg-secondary/60 hover:bg-secondary py-1 w-full rounded-sm [&.active]:dark:bg-secondary/80 [&.active]:bg-secondary"
              >
                <div className="flex items-center gap-2">
                  <menu.icon size={18} className="shrink-0 text-muted-foreground" />
                  <span>{t(menu.title)}</span>
                </div>
              </Link>
            </div>
          ))}

          {/* Integrations section */}
          <div className="mt-4">
            <span className="px-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t('common:integrations')}
              <span className="text-[11px] capitalize ml-2 font-medium px-2 py-0.5 rounded-full bg-blue-500/20 text-blue-600 dark:text-blue-400">
                {t('common:experimental')}
              </span>
            </span>
            <div className="mt-1 flex flex-col gap-1">
              {integrationSettings.map((menu) => (
                <Link
                  key={menu.title}
                  to={menu.route}
                  className="flex items-center gap-2 px-2 py-1 cursor-pointer hover:dark:bg-secondary/60 hover:bg-secondary rounded-sm [&.active]:dark:bg-secondary/80 [&.active]:bg-secondary"
                >
                  <menu.icon size={18} className="shrink-0 text-muted-foreground" />
                  <span>{t(menu.title)}</span>
                </Link>
              ))}
            </div>
          </div>

          {/* The engine */}
          {engines.length > 0 && (
            <div className="mt-4" data-testid="built-in-engine">
              <span className="px-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                {t('provider:builtInEngine')}
              </span>
              <div className="mt-1 flex flex-col gap-0.5">
                {engines.map(renderProvider)}
              </div>
            </div>
          )}

          {/* Model Providers section */}
          <div className="mt-4">
            <div className="flex items-center justify-between pl-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                {t('common:modelProviders')}
              </span>
              <AddProviderDialog onCreateProvider={createProvider}>
                <Button variant="ghost" size="icon-xs">
                  <IconPlus size={12} />
                </Button>
              </AddProviderDialog>
            </div>
            <div className="mt-1 flex flex-col gap-0.5">
              {activeServers.map(renderProvider)}
              {hiddenServers.length > 0 && (
                <>
                  <button
                    className="flex items-center justify-between px-2 py-1 w-full rounded-sm text-muted-foreground hover:bg-secondary/60"
                    onClick={() => setExpandedProviders(!expandedProviders)}
                  >
                    <span className="text-sm">
                      {t('common:hiddenProviders', {
                        count: hiddenServers.length,
                      })}
                    </span>
                    {expandedProviders ? (
                      <IconChevronDown size={14} />
                    ) : (
                      <IconChevronRight size={14} />
                    )}
                  </button>
                  {expandedProviders && hiddenServers.map(renderProvider)}
                </>
              )}
            </div>
            <div className="m-3" />
          </div>
        </div>
      </div>
    </>
  )
}

export default SettingsMenu
