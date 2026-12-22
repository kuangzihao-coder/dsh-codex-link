/**
 * Codex model catalog combining live `model/list` RPC with real `context_window`
 * metadata from `$CODEX_HOME/models_cache.json` and runtime usage updates.
 * @module dsh-codex-link/domain/model-catalog
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { LlmModelInfo, LlmModelReasoningInfo, LlmResolvedModelInfo, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { DEFAULT_CONTEXT_WINDOW, EFFORT_LABELS, PROVIDER_ID } from '../common/constants.ts'
import { estimatedWindow, officialContextWindow, windowOverride } from '../common/context.ts'
import type { CodexModelEntry, ContextLimits, RuntimeConfig } from '../common/types.ts'

export interface ModelCatalogDeps {
  readonly callRpc: <T>(method: string, params?: unknown) => Promise<T>
  readonly getCodexHome: () => string
  readonly getConfig: () => RuntimeConfig
  readonly onUpdated?: () => void
  readonly log?: (msg: string) => void
}

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}
}

function positiveInt(val: unknown): number | null {
  return typeof val === 'number' && Number.isSafeInteger(val) && val > 0 ? val : null
}

function parseLimits(r: Record<string, unknown>): ContextLimits {
  const contextWindow = positiveInt(r.context_window ?? r.contextWindow)
  const max = positiveInt(r.max_context_window ?? r.maxContextWindow)
  const percent = positiveInt(r.effective_context_window_percent ?? r.effectiveContextWindowPercent)
  return {
    contextWindow,
    maxContextWindow: max && contextWindow && max < contextWindow ? null : max,
    effectiveContextWindowPercent: percent && percent <= 100 ? percent : null,
  }
}

export async function readContextWindowsFromCache(codexHome: string): Promise<Map<string, ContextLimits>> {
  const map = new Map<string, ContextLimits>()
  try {
    const raw = await readFile(join(codexHome, 'models_cache.json'), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(asRecord(parsed).models)
        ? (asRecord(parsed).models as unknown[])
        : Array.isArray(asRecord(parsed).data)
          ? (asRecord(parsed).data as unknown[])
          : []
    for (const item of list) {
      const r = asRecord(item)
      const slug = typeof r.slug === 'string' ? r.slug : typeof r.id === 'string' ? r.id : typeof r.model === 'string' ? r.model : ''
      if (slug) map.set(slug, parseLimits(r))
    }
  } catch {
    // No confirmed limits. Leave configuration to Codex.
  }
  return map
}

/** Read the selected account's own cache, including after account changes. */
export async function getWindowOverride(
  home: string, model: string, mode: RuntimeConfig['contextWindowMode'],
): Promise<number | undefined> {
  if (mode !== 'extended' || !home) return
  const limits = (await readContextWindowsFromCache(home)).get(model)
  return limits && windowOverride(limits, mode)
}

export function parseModelListResponse(raw: unknown, contextWindows: ReadonlyMap<string, ContextLimits>): CodexModelEntry[] {
  const data = Array.isArray(asRecord(raw).data) ? (asRecord(raw).data as unknown[]) : []
  const entries: CodexModelEntry[] = []
  for (const item of data) {
    const m = asRecord(item)
    const id = typeof m.model === 'string' ? m.model : typeof m.id === 'string' ? m.id : ''
    if (!id) continue
    const displayName = typeof m.displayName === 'string' && m.displayName.trim() ? m.displayName.trim() : id
    const description = typeof m.description === 'string' ? m.description.trim() : ''
    const isDefault = m.isDefault === true
    const hidden = m.hidden === true
    const rawEfforts = Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : []
    const efforts: string[] = []
    for (const e of rawEfforts) {
      const val = typeof e === 'string' ? e : typeof asRecord(e).reasoningEffort === 'string' ? String(asRecord(e).reasoningEffort) : ''
      if (val && !efforts.includes(val)) efforts.push(val)
    }
    const defaultEffort =
      typeof m.defaultReasoningEffort === 'string' && m.defaultReasoningEffort
        ? m.defaultReasoningEffort
        : (efforts[0] ?? 'medium')
    const modalities = Array.isArray(m.inputModalities) ? m.inputModalities : []
    const supportsImages = modalities.includes('image')
    const limits = contextWindows.get(id) ?? contextWindows.get(typeof m.id === 'string' ? m.id : '') ?? parseLimits({})

    entries.push({
      id,
      model: id,
      displayName,
      description,
      isDefault,
      ...limits,
      officialContextWindow: officialContextWindow(id),
      observedContextWindow: null,
      efforts,
      defaultEffort,
      supportsImages,
      hidden,
    })
  }
  // Keep default model first for crisp picker UX
  entries.sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
  return entries
}

export class CodexModelCatalog {
  private entries: CodexModelEntry[] = []
  private readonly observedWindows = new Map<string, number>()
  private loadedHome: string | null = null
  private readonly loading = new Map<string, Promise<readonly CodexModelEntry[]>>()
  private lastLoadedAtMs = 0

  constructor(private readonly deps: ModelCatalogDeps) {}

  private observationKey(home: string, id: string, override?: number): string {
    return JSON.stringify([home, id, override])
  }

  get allModels(): readonly CodexModelEntry[] {
    const home = this.deps.getCodexHome()
    if (home !== this.loadedHome) return []
    const mode = this.deps.getConfig().contextWindowMode
    return this.entries.map((m) => ({
      ...m,
      observedContextWindow: this.observedWindows.get(this.observationKey(home, m.id, windowOverride(m, mode))) ?? null,
    }))
  }

  get defaultModelId(): string {
    const models = this.allModels
    return models.find((m) => m.isDefault)?.id ?? models[0]?.id ?? 'gpt-6.3-astra'
  }

  recordContextWindow(home: string, modelId: string, contextWindow: number, override?: number): void {
    if (!home || !modelId || !positiveInt(contextWindow)) return
    const key = this.observationKey(home, modelId, override)
    if (this.observedWindows.get(key) === contextWindow) return
    this.observedWindows.set(key, contextWindow)
    if (home === this.loadedHome) this.deps.onUpdated?.()
  }

  async ensureLoaded(): Promise<readonly CodexModelEntry[]> {
    if (this.loadedHome === this.deps.getCodexHome() && Date.now() - this.lastLoadedAtMs < 5 * 60 * 1000) {
      return this.allModels
    }
    try {
      return await this.refresh()
    } catch {
      return this.allModels
    }
  }

  async refresh(): Promise<readonly CodexModelEntry[]> {
    const home = this.deps.getCodexHome()
    const pending = this.loading.get(home)
    if (pending) return pending
    const task = (async () => {
      const raw = await this.deps.callRpc<unknown>('model/list', { includeHidden: false })
      // model/list may populate a new account's cache on first use.
      const parsed = parseModelListResponse(raw, await readContextWindowsFromCache(home))
      if (parsed.length > 0 && home === this.deps.getCodexHome()) {
        this.loadedHome = home
        this.entries = parsed
        this.lastLoadedAtMs = Date.now()
        this.deps.onUpdated?.()
      }
      return this.allModels
    })().finally(() => this.loading.delete(home))
    this.loading.set(home, task)
    return task
  }

  /** Models advertised in DSH's native `/model` picker (filtered by `selectedModels` whitelist). */
  async listDshModels(): Promise<LlmModelInfo[]> {
    const models = await this.ensureLoaded()
    const cfg = this.deps.getConfig()
    const allow = new Set(cfg.selectedModels)
    const visible = models.filter((m) => !m.hidden && (allow.size === 0 || allow.has(m.id)))
    const list = visible.length > 0 ? visible : models.filter((m) => !m.hidden)
    return list.map((m) => ({
      provider: PROVIDER_ID,
      id: m.id,
      name: m.displayName,
      ...(m.description ? { description: m.description } : {}),
      inputModalities: m.supportsImages ? ['text', 'image'] : ['text'],
      ...(m.isDefault ? { badge: { text: { en: 'Default', zh: '默认' }, tone: 'info' as const } } : {}),
    }))
  }

  async resolveDshModel(modelId: string): Promise<LlmResolvedModelInfo> {
    const found = (await this.ensureLoaded()).find((m) => m.id === modelId)
    const cfg = this.deps.getConfig()
    const cw = found?.observedContextWindow
      ?? (found && estimatedWindow(found, cfg.contextWindowMode))
      ?? found?.contextWindow
      ?? DEFAULT_CONTEXT_WINDOW
    const efforts = found?.efforts ?? ['low', 'medium', 'high', 'xhigh']
    const preferredDefault =
      cfg.defaultEffort && cfg.defaultEffort !== 'auto' && efforts.includes(cfg.defaultEffort)
        ? cfg.defaultEffort
        : (found?.defaultEffort ?? efforts[0])

    const reasoning: LlmModelReasoningInfo | undefined =
      efforts.length > 0
        ? {
            efforts: efforts.map((id) => ({
              id: id as ReasoningEffortId,
              name: EFFORT_LABELS[id] ? `${id} (${EFFORT_LABELS[id]})` : id,
            })),
            ...(preferredDefault ? { defaultEffort: preferredDefault as ReasoningEffortId } : {}),
          }
        : undefined

    return {
      provider: PROVIDER_ID,
      id: modelId,
      name: found?.displayName ?? modelId,
      context: { contextWindow: cw },
      inputModalities: (found?.supportsImages ?? true) ? ['text', 'image'] : ['text'],
      ...(reasoning ? { reasoning } : {}),
    }
  }
}
