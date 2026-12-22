/**
 * Persists DSH sessionId <-> (accountId, Codex threadId) mappings so sessions
 * survive DSH restarts and remember which pool account owns each thread.
 * @module dsh-codex-link/domain/session-store
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { PRIMARY_ACCOUNT_ID } from '../common/constants.ts'

export interface SavedSessionBinding {
  readonly threadId: string
  readonly accountId: string
  readonly model?: string
  readonly updatedAtMs: number
}

const MAX_SAVED_BINDINGS = 500

export class SessionStore {
  private readonly filePath: string
  private readonly bindings = new Map<string, SavedSessionBinding>()
  private saveTimer: NodeJS.Timeout | null = null

  constructor(dataDir: string) {
    this.filePath = join(dataDir, 'sessions.json')
  }

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        for (const [sid, val] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof val === 'object' && val !== null) {
            const rec = val as Record<string, unknown>
            if (typeof rec.threadId === 'string' && rec.threadId) {
              this.bindings.set(sid, {
                threadId: rec.threadId,
                accountId: typeof rec.accountId === 'string' && rec.accountId.trim() ? rec.accountId.trim() : PRIMARY_ACCOUNT_ID,
                ...(typeof rec.model === 'string' ? { model: rec.model } : {}),
                updatedAtMs: typeof rec.updatedAtMs === 'number' ? rec.updatedAtMs : Date.now(),
              })
            }
          }
        }
      }
    } catch {
      // fresh install
    }
  }

  get(sessionId: string): SavedSessionBinding | undefined {
    return this.bindings.get(sessionId)
  }

  set(sessionId: string, threadId: string, model?: string, accountId: string = PRIMARY_ACCOUNT_ID): void {
    this.bindings.set(sessionId, {
      threadId,
      accountId: accountId || PRIMARY_ACCOUNT_ID,
      ...(model ? { model } : {}),
      updatedAtMs: Date.now(),
    })
    this.trim()
    this.scheduleSave()
  }

  delete(sessionId: string): void {
    if (this.bindings.delete(sessionId)) {
      this.scheduleSave()
    }
  }

  deleteByAccount(accountId: string): void {
    let changed = false
    for (const [sid, b] of [...this.bindings.entries()]) {
      if (b.accountId === accountId) {
        this.bindings.delete(sid)
        changed = true
      }
    }
    if (changed) this.scheduleSave()
  }

  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    const obj: Record<string, SavedSessionBinding> = {}
    for (const [k, v] of this.bindings) obj[k] = v
    try {
      await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 })
      const tmp = `${this.filePath}.${Date.now()}.tmp`
      await writeFile(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 })
      await rename(tmp, this.filePath)
    } catch {
      // best effort persistence
    }
  }

  private trim(): void {
    if (this.bindings.size <= MAX_SAVED_BINDINGS) return
    const sorted = [...this.bindings.entries()].sort((a, b) => a[1].updatedAtMs - b[1].updatedAtMs)
    const excess = this.bindings.size - MAX_SAVED_BINDINGS
    for (let i = 0; i < excess; i++) {
      const key = sorted[i]?.[0]
      if (key) this.bindings.delete(key)
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      void this.flush()
    }, 300)
    this.saveTimer.unref?.()
  }
}
