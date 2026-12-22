/**
 * Persistent server-side configuration store (`$DSH_HOME/codex-link/runtime-overrides.json`).
 * Hot-merges defaults <- entryConfig <- persisted runtime overrides.
 * @module dsh-codex-link/domain/config-store
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { defaultRuntimeConfig, mergeRuntimeConfig } from '../common/format.ts'
import type { RuntimeConfig } from '../common/types.ts'

export class ConfigStore {
  private current: RuntimeConfig
  private overrides: Record<string, unknown> = {}
  private readonly listeners = new Set<(next: RuntimeConfig, changedKeys: string[]) => void>()
  private readonly filePath: string

  constructor(
    dataDir: string,
    private readonly basePatch: unknown = {},
  ) {
    this.filePath = join(dataDir, 'runtime-overrides.json')
    this.current = mergeRuntimeConfig(defaultRuntimeConfig(), basePatch)
  }

  get config(): RuntimeConfig {
    return this.current
  }

  subscribe(fn: (next: RuntimeConfig, changedKeys: string[]) => void): () => void {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  async load(): Promise<RuntimeConfig> {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        this.overrides = parsed as Record<string, unknown>
      }
    } catch {
      this.overrides = {}
    }
    const withBase = mergeRuntimeConfig(defaultRuntimeConfig(), this.basePatch)
    this.current = mergeRuntimeConfig(withBase, this.overrides)
    return this.current
  }

  async update(patch: Record<string, unknown>): Promise<{ config: RuntimeConfig; changedKeys: string[] }> {
    const prev = this.current
    const nextOverrides: Record<string, unknown> = { ...this.overrides }
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'handoff' && typeof v === 'object' && v !== null) {
        const prevH =
          typeof nextOverrides.handoff === 'object' && nextOverrides.handoff !== null
            ? (nextOverrides.handoff as Record<string, unknown>)
            : {}
        nextOverrides.handoff = { ...prevH, ...(v as Record<string, unknown>) }
      } else {
        nextOverrides[k] = v
      }
    }
    const withBase = mergeRuntimeConfig(defaultRuntimeConfig(), this.basePatch)
    const next = mergeRuntimeConfig(withBase, nextOverrides)
    const changedKeys = Object.keys(next).filter(
      (k) => JSON.stringify((prev as unknown as Record<string, unknown>)[k]) !== JSON.stringify((next as unknown as Record<string, unknown>)[k]),
    )

    this.overrides = nextOverrides
    this.current = next
    await this.saveAtomic(nextOverrides)

    if (changedKeys.length > 0) {
      for (const listener of this.listeners) {
        try {
          listener(next, changedKeys)
        } catch {
          // isolate subscriber failures
        }
      }
    }
    return { config: next, changedKeys }
  }

  private async saveAtomic(data: Record<string, unknown>): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 })
    const tmp = `${this.filePath}.${Date.now()}.tmp`
    await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
    await rename(tmp, this.filePath)
  }
}
