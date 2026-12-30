import { PROVIDER_ICONS } from '@/constants/providerIcons'

/** The logo of llama.cpp, where the others are icons of a set. */
export function IconLlamacpp({
  size,
  className,
}: {
  size: number
  className?: string
}) {
  return (
    <img
      src={PROVIDER_ICONS.llamacpp}
      alt=""
      width={size}
      height={size}
      className={className}
      data-testid="llamacpp-icon"
    />
  )
}
