import { PROVIDER_ICONS } from './providerIcons'

/**
 * Every remote provider is a custom provider: a name, an icon, a wire format, a base
 * URL and an API key the user entered. A preset only fills those fields in on the
 * "add provider" form. Nothing else in the app looks at it, and nothing records
 * that a provider came from one.
 */
export type ProviderPreset = {
  name: string
  icon: string
  apiType: ProviderApiType
  baseUrl: string
}

export const providerPresets: ProviderPreset[] = [
  {
    name: 'OpenAI',
    icon: PROVIDER_ICONS.openai,
    apiType: 'openai',
    baseUrl: 'https://api.openai.com/v1',
  },
  {
    name: 'Azure OpenAI',
    icon: PROVIDER_ICONS.azure,
    apiType: 'openai',
    baseUrl: 'https://YOUR-RESOURCE-NAME.openai.azure.com/openai/v1',
  },
  {
    name: 'Anthropic',
    icon: PROVIDER_ICONS.anthropic,
    apiType: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
  },
  {
    name: 'OpenRouter',
    icon: PROVIDER_ICONS.openrouter,
    apiType: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
  },
  {
    name: 'Mistral',
    icon: PROVIDER_ICONS.mistral,
    apiType: 'openai',
    baseUrl: 'https://api.mistral.ai/v1',
  },
  {
    name: 'Groq',
    icon: PROVIDER_ICONS.groq,
    apiType: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
  },
  {
    name: 'xAI',
    icon: PROVIDER_ICONS.xai,
    apiType: 'openai',
    baseUrl: 'https://api.x.ai/v1',
  },
  {
    name: 'Gemini',
    icon: PROVIDER_ICONS.gemini,
    apiType: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
  },
  {
    name: 'MiniMax',
    icon: PROVIDER_ICONS.minimax,
    apiType: 'openai',
    baseUrl: 'https://api.minimax.io/v1',
  },
  {
    name: 'Hugging Face',
    icon: PROVIDER_ICONS.huggingface,
    apiType: 'openai',
    baseUrl: 'https://router.huggingface.co/v1',
  },
  {
    name: 'NVIDIA NIM',
    icon: PROVIDER_ICONS.nvidia,
    apiType: 'openai',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
  },
]

/** The settings rows of a remote provider's page. */
export function remoteProviderSettings(
  apiType: ProviderApiType,
  baseUrl: string,
  apiKey = ''
): ProviderSetting[] {
  const placeholder =
    apiType === 'anthropic'
      ? 'https://api.anthropic.com/v1'
      : 'https://api.openai.com/v1'
  return [
    {
      key: 'api-key',
      title: 'API Key',
      description: 'The key this provider authenticates requests with.',
      controller_type: 'input',
      controller_props: {
        placeholder: 'Insert API Key',
        value: apiKey,
        type: 'password',
        input_actions: ['unobscure', 'copy'],
      },
    },
    {
      key: 'base-url',
      title: 'Base URL',
      description:
        'The endpoint requests are sent to, up to and including the version segment.',
      controller_type: 'input',
      controller_props: { placeholder, value: baseUrl },
    },
  ] as ProviderSetting[]
}

export function createRemoteProvider(
  name: string,
  baseUrl: string,
  apiKey: string,
  apiType: ProviderApiType,
  icon = '',
  request?: ProviderRequestOptions
): ProviderObject {
  return {
    provider: name,
    icon,
    active: true,
    models: [],
    settings: remoteProviderSettings(apiType, baseUrl, apiKey),
    api_key: apiKey,
    base_url: baseUrl,
    api_type: apiType,
    request,
  }
}
