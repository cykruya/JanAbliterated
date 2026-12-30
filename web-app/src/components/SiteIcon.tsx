import { cn } from '@/lib/utils'
import { hostOf } from '@/lib/webUrl'

/**
 * Stands in for a site's icon with the first letter of its name. The real icon
 * would have to be requested, which tells someone what is being read.
 */
export const SiteIcon = ({
  url,
  className,
}: {
  url: string
  className?: string
}) => (
  <span
    aria-hidden
    className={cn(
      'inline-flex size-4 shrink-0 select-none items-center justify-center rounded-full border border-border/60 bg-white text-[9px] font-semibold uppercase leading-none text-neutral-600',
      className
    )}
  >
    {Array.from(hostOf(url))[0] ?? '?'}
  </span>
)
