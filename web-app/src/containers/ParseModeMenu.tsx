import { useState } from 'react'
import { ChevronsUpDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { uploadMode, uploadServerOf, uploadServers } from '@/lib/mcpUploads'
import { cn } from '@/lib/utils'
import type { ParseMode } from '@/types/attachment'

const MODES = [
  ['auto', 'parseModeAuto'],
  ['inline', 'parseModeInline'],
  ['embeddings', 'parseModeEmbeddings'],
  ['copy', 'parseModeCopy'],
  ['prompt', 'parseModePrompt'],
] as const

type ParseModeMenuProps = {
  value: ParseMode
  onChange: (value: ParseMode) => void
}

/** What is to be done with the documents a user attaches. */
export function ParseModeMenu({ value, onChange }: ParseModeMenuProps) {
  const { t } = useTranslation()
  const [servers, setServers] = useState<string[]>([])
  const chosen = uploadServerOf(value)

  // Which servers there are changes with what is turned on.
  const load = () =>
    uploadServers()
      .then((servers) => setServers(servers.map(({ name }) => name)))
      .catch((e) => console.error('Failed to list the MCP servers:', e))

  const mark = (isChosen: boolean) =>
    cn('my-1', isChosen && 'bg-secondary/60 hover:bg-secondary/40')
  const label =
    chosen ??
    t(
      `settings:attachments.${MODES.find(([mode]) => mode === value)?.[1] ?? 'parseModeAuto'}`
    )
  // It stays in the list while it is off, as it is what is set.
  const listed =
    chosen && !servers.includes(chosen) ? [...servers, chosen] : servers

  return (
    <DropdownMenu onOpenChange={(open) => open && void load()}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className="w-full justify-between"
          title={chosen ? t('settings:attachments.parseModeMcp') : label}
          data-testid="parse-mode"
        >
          <span className="max-w-42 line-clamp-1">
            {chosen ? `MCP: ${chosen}` : label}
          </span>
          <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground ml-2" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {MODES.map(([mode, key]) => (
          <DropdownMenuItem
            key={mode}
            className={mark(mode === value)}
            onClick={() => onChange(mode)}
          >
            {t(`settings:attachments.${key}`)}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className={mark(!!chosen)}>
            {t('settings:attachments.parseModeMcp')}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-w-72">
            {listed.length === 0 && (
              <DropdownMenuItem disabled>
                {t('settings:attachments.parseModeNoMcp')}
              </DropdownMenuItem>
            )}
            {listed.map((name) => (
              <DropdownMenuItem
                key={name}
                className={mark(name === chosen)}
                onClick={() => onChange(uploadMode(name))}
              >
                {name}
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
