import { PROVIDER_ICONS } from '@/constants/providerIcons'
import { cn } from '@/lib/utils'

const mask = `url(${PROVIDER_ICONS.llamacpp}) center / contain no-repeat`

/** The logo of llama.cpp in the color of the text, as the icons it is next to. */
export function IconLlamacpp({
  size,
  className,
}: {
  size: number
  className?: string
}) {
  return (
    <span
      aria-hidden
      data-testid="llamacpp-icon"
      className={cn('inline-block bg-current', className)}
      style={{ width: size, height: size, WebkitMask: mask, mask }}
    />
  )
}
