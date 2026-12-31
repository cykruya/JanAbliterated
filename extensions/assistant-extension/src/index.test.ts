import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fs } from '@janhq/core'
import JanAssistantExtension from './index'

// In-memory filesystem backing the mocked @janhq/core fs. Keys are the
// virtual paths the extension builds (joinPath joins with '/').
const ROOT = 'file://assistants'

let files: Map<string, string>
let dirs: Set<string>

function installFs() {
  files = new Map()
  dirs = new Set()

  vi.mocked(fs.existsSync).mockImplementation(async (p: string) =>
    dirs.has(p) || files.has(p)
  )
  vi.mocked(fs.mkdir).mockImplementation(async (p: string) => {
    dirs.add(p)
  })
  vi.mocked(fs.writeFileSync).mockImplementation(
    async (p: string, data: string) => {
      files.set(p, data)
    }
  )
  vi.mocked(fs.readFileSync).mockImplementation(async (p: string) => {
    if (!files.has(p)) throw new Error(`ENOENT: ${p}`)
    return files.get(p) as string
  })
  vi.mocked(fs.rm).mockImplementation(async (p: string) => {
    files.delete(p)
  })
  vi.mocked(fs.readdirSync).mockImplementation(async (p: string) => {
    const prefix = `${p}/`
    const names = new Set<string>()
    const keys = Array.from(files.keys()).concat(Array.from(dirs))
    for (const key of keys) {
      if (key.startsWith(prefix)) {
        names.add(key.slice(prefix.length).split('/')[0])
      }
    }
    return Array.from(names)
  })
}

// The mocked base class ignores constructor args; the two positional args
// satisfy BaseExtension's real type signature under tsc.
function makeExt(): JanAssistantExtension {
  return new JanAssistantExtension('', '')
}

function seedAssistant(id: string, data: Record<string, unknown>) {
  dirs.add(ROOT)
  dirs.add(`${ROOT}/${id}`)
  files.set(`${ROOT}/${id}/assistant.json`, JSON.stringify(data))
}

function readAssistant(id: string): any {
  return JSON.parse(files.get(`${ROOT}/${id}/assistant.json`) as string)
}

beforeEach(() => {
  vi.clearAllMocks()
  installFs()
})

describe('getAssistants', () => {
  it('waits for the first one', async () => {
    const result = await makeExt().getAssistants()
    expect(result.map((a) => a.name)).toEqual(['JanAbliterated'])
  })

  it('reads and parses stored assistants', async () => {
    seedAssistant('alpha', { id: 'alpha', name: 'Alpha' })
    seedAssistant('beta', { id: 'beta', name: 'Beta' })
    const ext = makeExt()
    const result = await ext.getAssistants()
    expect(result.map((a) => a.id).sort()).toEqual(['alpha', 'beta'])
  })

  it('skips directories without an assistant.json', async () => {
    seedAssistant('alpha', { id: 'alpha', name: 'Alpha' })
    dirs.add(`${ROOT}/orphan`)
    const ext = makeExt()
    const result = await ext.getAssistants()
    expect(result).toHaveLength(1)
    expect(result[0].id).toBe('alpha')
  })

  it('skips assistants whose json fails to parse and keeps the valid ones', async () => {
    seedAssistant('alpha', { id: 'alpha', name: 'Alpha' })
    dirs.add(`${ROOT}/broken`)
    files.set(`${ROOT}/broken/assistant.json`, '{not valid json')
    const ext = makeExt()
    const result = await ext.getAssistants()
    expect(result.map((a) => a.id)).toEqual(['alpha'])
  })
})

describe('createAssistant', () => {
  it('creates the assistant folder and writes assistant.json', async () => {
    const ext = makeExt()
    await ext.createAssistant({ id: 'new', name: 'New' } as any)
    expect(dirs.has(`${ROOT}/new`)).toBe(true)
    expect(readAssistant('new')).toMatchObject({ id: 'new', name: 'New' })
  })

  it('does not recreate an existing folder but still writes the file', async () => {
    dirs.add(`${ROOT}/existing`)
    const ext = makeExt()
    await ext.createAssistant({ id: 'existing', name: 'X' } as any)
    expect(fs.mkdir).not.toHaveBeenCalled()
    expect(readAssistant('existing')).toMatchObject({ id: 'existing' })
  })

  it('serializes the assistant as pretty-printed JSON', async () => {
    const ext = makeExt()
    await ext.createAssistant({ id: 'p', name: 'P' } as any)
    const raw = files.get(`${ROOT}/p/assistant.json`) as string
    expect(raw).toContain('\n  ')
  })
})

describe('deleteAssistant', () => {
  it('removes assistant.json when it exists', async () => {
    seedAssistant('gone', { id: 'gone' })
    const ext = makeExt()
    await ext.deleteAssistant({ id: 'gone' } as any)
    expect(files.has(`${ROOT}/gone/assistant.json`)).toBe(false)
  })

  it('is a no-op when the assistant does not exist', async () => {
    const ext = makeExt()
    await ext.deleteAssistant({ id: 'missing' } as any)
    expect(fs.rm).not.toHaveBeenCalled()
  })
})

describe('onLoad', () => {
  it('creates one assistant at the first start, which sets no parameters', async () => {
    const ext = makeExt()
    await ext.onLoad()
    const { defaultAssistant } = ext as any
    expect(readAssistant(defaultAssistant.id)).toEqual(
      JSON.parse(JSON.stringify(defaultAssistant))
    )
    expect(defaultAssistant.parameters).toBeUndefined()
    expect(files.size).toBe(1)
  })

  it('changes nothing afterwards', async () => {
    seedAssistant('jan', { id: 'jan', name: 'Custom', instructions: 'mine' })
    const before = new Map(files)
    await makeExt().onLoad()
    expect(files).toEqual(before)
  })

  it('does not bring back assistants the user has deleted', async () => {
    const ext = makeExt()
    await ext.onLoad()
    await ext.deleteAssistant((ext as any).defaultAssistant)
    await makeExt().onLoad()
    expect(await ext.getAssistants()).toEqual([])
  })
})
