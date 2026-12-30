/**
 * Every remote provider is a custom provider: a name, a wire format, a base URL
 * and an API key the user entered. A preset only fills those fields in on the
 * "add provider" form. Nothing else in the app looks at it, and nothing records
 * that a provider came from one.
 */
export type ProviderPreset = {
  /** Label in the preset list. */
  label: string
  name: string
  apiType: ProviderApiType
  baseUrl: string
}

export const providerPresets: ProviderPreset[] = [
  {
    label: 'OpenAI',
    name: 'openai',
    apiType: 'openai',
    baseUrl: 'https://api.openai.com/v1',
  },
  {
    label: 'Azure OpenAI',
    name: 'azure',
    apiType: 'openai',
    baseUrl: 'https://YOUR-RESOURCE-NAME.openai.azure.com/openai/v1',
  },
  {
    label: 'Anthropic',
    name: 'anthropic',
    apiType: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
  },
  {
    label: 'OpenRouter',
    name: 'openrouter',
    apiType: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
  },
  {
    label: 'Mistral',
    name: 'mistral',
    apiType: 'openai',
    baseUrl: 'https://api.mistral.ai/v1',
  },
  {
    label: 'Groq',
    name: 'groq',
    apiType: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
  },
  {
    label: 'xAI',
    name: 'xai',
    apiType: 'openai',
    baseUrl: 'https://api.x.ai/v1',
  },
  {
    label: 'Gemini',
    name: 'gemini',
    apiType: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
  },
  {
    label: 'MiniMax',
    name: 'minimax',
    apiType: 'openai',
    baseUrl: 'https://api.minimax.io/v1',
  },
  {
    label: 'Hugging Face',
    name: 'huggingface',
    apiType: 'openai',
    baseUrl: 'https://router.huggingface.co/v1',
  },
  {
    label: 'NVIDIA NIM',
    name: 'nvidia',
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
  apiType: ProviderApiType
): ProviderObject {
  return {
    provider: name,
    active: true,
    models: [],
    settings: remoteProviderSettings(apiType, baseUrl, apiKey),
    api_key: apiKey,
    base_url: baseUrl,
    api_type: apiType,
  }
}
