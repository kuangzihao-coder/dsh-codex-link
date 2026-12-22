import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { estimatedWindow, formatWindow } from '../src/common/context.ts'
import { defaultRuntimeConfig, mergeRuntimeConfig } from '../src/common/format.ts'
import { ConfigStore } from '../src/domain/config-store.ts'
import { CodexModelCatalog, getWindowOverride, readContextWindowsFromCache } from '../src/domain/model-catalog.ts'

const id = 'gpt-6.3-astra'
const dirs: string[] = []
async function home(models: unknown[]) {
  const dir = await mkdtemp(join(tmpdir(), 'context-catalog-'))
  dirs.push(dir)
  await writeFile(join(dir, 'models_cache.json'), JSON.stringify({ models }))
  return dir
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const astra = { slug: id, context_window: 272000, max_context_window: 872000, effective_context_window_percent: 95 }

describe('Codex context windows', () => {
  it('preserves defaults across usage and refresh, isolating observations by account and requested window', async () => {
    const first = await home([astra])
    const second = await home([{ id, contextWindow: 500000, maxContextWindow: 600000, effectiveContextWindowPercent: 95 }])
    let active = first
    const cfg = defaultRuntimeConfig()
    const catalog = new CodexModelCatalog({
      getConfig: () => cfg,
      getCodexHome: () => active,
      callRpc: async <T>() => ({ data: [{ model: id }, { model: 'other' }] }) as T,
    })
    await catalog.refresh()
    expect(catalog.allModels[1]).toMatchObject({ officialContextWindow: null, contextWindow: null })
    expect((await catalog.resolveDshModel(id)).context?.contextWindow).toBe(258400)
    catalog.recordContextWindow(first, id, 258400)
    catalog.recordContextWindow(second, id, 470000)
    await catalog.refresh()
    expect(catalog.allModels[0]).toMatchObject({
      officialContextWindow: 1050000, contextWindow: 272000, maxContextWindow: 872000, observedContextWindow: 258400,
    })
    cfg.contextWindowMode = 'extended'
    expect(catalog.allModels[0]?.observedContextWindow).toBeNull()
    expect(estimatedWindow(catalog.allModels[0]!, 'extended')).toBe(828400)
    catalog.recordContextWindow(first, id, 810000, 872000)
    expect((await catalog.resolveDshModel(id)).context?.contextWindow).toBe(810000)
    cfg.contextWindowMode = 'default'
    expect(catalog.allModels[0]?.observedContextWindow).toBe(258400)
    active = second
    expect(catalog.allModels).toEqual([])
    expect((await catalog.resolveDshModel(id)).context?.contextWindow).toBe(470000)
    expect(estimatedWindow(catalog.allModels[0]!, 'default')).toBe(475000)
    expect(await getWindowOverride(second, id, 'extended')).toBe(600000)
  })

  it('does not request unsupported, missing, malformed or smaller limits', async () => {
    const dir = await home([astra, { ...astra, slug: 'small', max_context_window: 100, effective_context_window_percent: 110 },
      { ...astra, slug: 'malformed', max_context_window: '999999' }])
    expect(await getWindowOverride(dir, id, 'default')).toBeUndefined()
    for (const model of ['small', 'malformed', 'missing']) {
      expect(await getWindowOverride(dir, model, 'extended')).toBeUndefined()
    }
    const limits = (await readContextWindowsFromCache(dir)).get('small')!
    expect(estimatedWindow(limits, 'default')).toBeNull()
    await writeFile(join(dir, 'models_cache.json'), '{')
    expect(await getWindowOverride(dir, id, 'extended')).toBeUndefined()
  })

  it('keeps extensions opt-in and persists an explicit selection', async () => {
    const dir = await home([])
    const store = new ConfigStore(dir)
    expect(store.config.contextWindowMode).toBe('default')
    expect(mergeRuntimeConfig(store.config, { contextWindowMode: 'unlimited' }).contextWindowMode).toBe('default')
    await store.update({ contextWindowMode: 'extended' })
    expect((await new ConfigStore(dir).load()).contextWindowMode).toBe('extended')
    expect([1050000, 258400, 872000, 828400, null].map(formatWindow)).toEqual(['1,050K', '258.4K', '872K', '828.4K', '—'])
  })
})
