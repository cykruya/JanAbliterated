import { createFileRoute } from '@tanstack/react-router'
import { useCallback, useEffect, useState } from 'react'
import { route } from '@/constants/routes'
import HeaderPage from '@/containers/HeaderPage'
import SettingsMenu from '@/containers/SettingsMenu'
import { Card, CardItem } from '@/containers/Card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { IconFolderCode, IconTrash, IconPencil } from '@tabler/icons-react'
import { toast } from 'sonner'
import { LimitInput } from '@/containers/LimitInput'
import { DEFAULT_MEMORY_LIMIT, useMemorySettings } from '@/hooks/useMemorySettings'
import { useTranslation } from '@/i18n/react-i18next-compat'
import {
  storePath,
  revealStore,
  listMemories,
  readMemory,
  writeMemory,
  deleteMemory,
} from '@/lib/agentWorkspace'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const Route = createFileRoute(route.settings.memories as any)({
  component: MemoriesContent,
})

/** An open editor. `original` is unset when creating, which is what unlocks the
 * name field: renaming an existing note would mean a write plus a delete. */
type Editor = {
  original?: string
  name: string
  content: string
}

const messageOf = (e: unknown): string =>
  e && typeof e === 'object' && 'message' in e
    ? String((e as { message: unknown }).message)
    : String(e)

/** What the "Remember" button of the chats has saved, and every chat gets to read. */
function MemoriesContent() {
  const { t } = useTranslation()
  const [path, setPath] = useState('')
  const [memories, setMemories] = useState<string[]>([])
  const [editor, setEditor] = useState<Editor | null>(null)
  const [saving, setSaving] = useState(false)
  const { limit, setLimit } = useMemorySettings()

  /** Do `action`, and say so if it fails. */
  const attempt = useCallback(
    async (failure: string, action: () => Promise<void>) => {
      try {
        await action()
      } catch (e) {
        toast.error(t(`settings:memories.${failure}`), {
          description: messageOf(e),
        })
      }
    },
    [t]
  )

  const refresh = useCallback(
    () =>
      attempt('loadFailed', async () => {
        const [nextPath, nextMemories] = await Promise.all([
          storePath(),
          listMemories(),
        ])
        setPath(nextPath)
        setMemories(nextMemories)
      }),
    [attempt]
  )

  useEffect(() => {
    refresh()
  }, [refresh])

  const openEditor = (name: string) =>
    attempt('loadFailed', async () => {
      const content = await readMemory(name)
      setEditor({ original: name, name, content })
    })

  const save = async () => {
    const name = editor?.name.trim()
    if (!editor || !name) return
    setSaving(true)
    await attempt('saveFailed', async () => {
      await writeMemory(name, editor.content)
      setEditor(null)
      await refresh()
    })
    setSaving(false)
  }

  const remove = (name: string) =>
    attempt('deleteFailed', async () => {
      await deleteMemory(name)
      await refresh()
    })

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
          <Card
            header={
              <div className="flex items-start justify-between gap-4 mb-4">
                <div className="space-y-1">
                  <h1 className="text-foreground font-studio font-medium text-base">
                    {t('common:memories')}
                  </h1>
                  <p className="text-muted-foreground leading-normal">
                    {t('settings:memories.description')}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {/* The path is a tooltip, not a row: it derives from the data
                      folder that Settings > General already owns. */}
                  <Button
                    variant="link"
                    size="sm"
                    className="gap-1.5"
                    title={path}
                    onClick={() => attempt('revealFailed', revealStore)}
                    disabled={!path}
                  >
                    <IconFolderCode size={16} />
                    {t('settings:memories.openFolder')}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setEditor({ name: '', content: '' })}
                  >
                    {t('settings:memories.add')}
                  </Button>
                </div>
              </div>
            }
          >
            <CardItem
              title={t('settings:memories.limit')}
              description={t('settings:memories.limitDesc')}
              actions={
                <LimitInput
                  aria-label={t('settings:memories.limit')}
                  data-testid="memories-limit"
                  value={limit}
                  defaultValue={DEFAULT_MEMORY_LIMIT}
                  onChange={setLimit}
                />
              }
            />
            {memories.length === 0 && (
              <CardItem description={t('settings:memories.empty')} />
            )}
            {memories.map((name) => (
              <CardItem
                key={name}
                title={name}
                actions={
                  <div className="flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      title={t('common:edit')}
                      onClick={() => openEditor(name)}
                    >
                      <IconPencil size={16} className="text-muted-foreground" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      title={t('common:delete')}
                      onClick={() => remove(name)}
                    >
                      <IconTrash size={16} className="text-destructive" />
                    </Button>
                  </div>
                }
              />
            ))}
          </Card>
        </div>
      </div>

      <Dialog
        open={editor !== null}
        onOpenChange={(open) => !open && setEditor(null)}
      >
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t('settings:memories.edit')}</DialogTitle>
            <DialogDescription>
              {t('settings:memories.editDesc')}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Input
              type="text"
              placeholder={t('settings:memories.namePlaceholder')}
              value={editor?.name ?? ''}
              // Locked once the note exists: a new name would create a second
              // note rather than rename this one.
              disabled={editor?.original !== undefined}
              onChange={(e) =>
                setEditor((prev) =>
                  prev ? { ...prev, name: e.target.value } : prev
                )
              }
            />
            <Textarea
              className="min-h-64 font-mono text-xs"
              placeholder={t('settings:memories.contentPlaceholder')}
              value={editor?.content ?? ''}
              onChange={(e) =>
                setEditor((prev) =>
                  prev ? { ...prev, content: e.target.value } : prev
                )
              }
            />
          </div>
          <DialogFooter>
            <Button variant="link" onClick={() => setEditor(null)}>
              {t('common:cancel')}
            </Button>
            <Button onClick={save} disabled={saving || !editor?.name.trim()}>
              {t('common:save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
