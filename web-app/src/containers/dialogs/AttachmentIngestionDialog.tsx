import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { useAttachmentIngestionPrompt } from '@/hooks/useAttachmentIngestionPrompt'
import { useTranslation } from '@/i18n'
import { uploadServerOf } from '@/lib/mcpUploads'
import { formatBytes } from '@/lib/utils'

export default function AttachmentIngestionDialog() {
  const { t } = useTranslation()
  const { isModalOpen, currentAttachment, currentIndex, totalCount, options, shellOff, choose, cancel } = useAttachmentIngestionPrompt()

  if (!isModalOpen || !currentAttachment) return null

  return (
    <Dialog open={isModalOpen} onOpenChange={(open) => !open && cancel()}>
      <DialogContent onInteractOutside={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>
            {t('common:attachmentsIngestion.title')}
            {totalCount > 1 && (
              <span className="text-sm font-normal text-muted-foreground ml-2">
                ({currentIndex + 1} of {totalCount})
              </span>
            )}
          </DialogTitle>
          <DialogDescription>
            {t('common:attachmentsIngestion.description')}
          </DialogDescription>
        </DialogHeader>

        <div className="border rounded-md p-3 bg-secondary">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-medium" title={currentAttachment.name}>
              {currentAttachment.name}
            </span>
            <span className="text-xs text-muted-foreground shrink-0">
              {currentAttachment.size && currentAttachment.size > 0
                ? formatBytes(currentAttachment.size, {
                    decimals: (value, unit) =>
                      unit === 'B' || value >= 10 ? 0 : 1,
                  })
                : ''}
            </span>
          </div>
        </div>

        <div className="flex flex-col gap-2">
          {options.map((option) => {
            const server = uploadServerOf(option)
            return (
              <Button
                key={option}
                size="sm"
                variant="outline"
                className="w-full"
                disabled={shellOff && option === 'copy'}
                onClick={() => choose(option)}
              >
                <span className="truncate">
                  {server === undefined
                    ? t(`common:attachmentsIngestion.${option}`)
                    : t('common:attachmentsIngestion.mcp', { server })}
                </span>
              </Button>
            )
          })}
          {shellOff && options.includes('copy') && (
            <p className="text-xs text-muted-foreground">
              {t('settings:shell.filesNeedShell')}
            </p>
          )}
        </div>

        <DialogFooter>
          <Button size="sm" variant="ghost" onClick={cancel}>
            {t('common:cancel')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
