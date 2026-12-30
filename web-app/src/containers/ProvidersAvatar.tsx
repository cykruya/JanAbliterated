import { getProviderTitle } from '@/lib/utils'

type ProvidersAvatarProps = {
  provider: Pick<ProviderObject, 'provider' | 'icon'>
}

const ProvidersAvatar = ({ provider }: ProvidersAvatarProps) =>
  provider.icon ? (
    <img
      src={provider.icon}
      alt={`${provider.provider} - Logo`}
      className="size-4.5 object-contain rounded-full"
      style={{
        imageRendering: '-webkit-optimize-contrast',
      }}
      loading="eager"
      decoding="sync"
      draggable={false}
    />
  ) : (
    <div className="flex size-4.5 rounded-full border items-center justify-center">
      <p className="text-xs leading-0 capitalize">
        {[...getProviderTitle(provider.provider)][0]}
      </p>
    </div>
  )

export default ProvidersAvatar
