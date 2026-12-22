/**
 * Browser API client & shared status store for `dsh-codex-link`.
 * Keeps HeaderBadge and Settings Console completely synchronized in real time,
 * with automatic fast polling whenever a device-code / OAuth login is pending.
 * @module dsh-codex-link/client/api
 */

import { useEffect, useState } from 'react'
import { ROUTE_PREFIX } from '../common/constants.ts'
import type {
  AccountLoginMode,
  EcosystemSnapshot,
  EcosystemSyncResult,
  LoginSessionView,
  StatusPayload,
} from '../common/types.ts'

interface StoreState {
  status: StatusPayload | null
  loading: boolean
  busyAction: string | null
  error: string | null
}

class CodexUiStore {
  private state: StoreState = {
    status: null,
    loading: false,
    busyAction: null,
    error: null,
  }
  private readonly listeners = new Set<() => void>()
  private modalOpen = false
  private readonly modalListeners = new Set<() => void>()
  private modalHostId: string | null = null
  private readonly modalHosts = new Map<string, (primary: boolean) => void>()
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private fastPollTimer: ReturnType<typeof setInterval> | null = null
  private inFlightFetch: Promise<StatusPayload | null> | null = null

  get snapshot(): StoreState {
    return this.state
  }

  get isModalOpen(): boolean {
    return this.modalOpen
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    if (this.listeners.size === 1) {
      if (!this.state.status && !this.state.loading) {
        void this.fetchStatus()
      }
      this.startBackgroundRefresh()
    }
    return () => {
      this.listeners.delete(fn)
      if (this.listeners.size === 0) {
        this.stopBackgroundRefresh()
        this.stopFastPoll()
      }
    }
  }

  subscribeModal(fn: () => void): () => void {
    this.modalListeners.add(fn)
    return () => {
      this.modalListeners.delete(fn)
    }
  }

  setModalOpen(open: boolean): void {
    if (this.modalOpen === open) return
    this.modalOpen = open
    if (open) void this.fetchStatus()
    for (const fn of this.modalListeners) fn()
  }

  registerModalHost(id: string, onPrimaryChange: (primary: boolean) => void): () => void {
    this.modalHosts.set(id, onPrimaryChange)
    if (this.modalHostId === null) {
      this.modalHostId = id
      onPrimaryChange(true)
    } else {
      onPrimaryChange(this.modalHostId === id)
    }
    return () => {
      this.modalHosts.delete(id)
      if (this.modalHostId === id) {
        const next = this.modalHosts.keys().next().value ?? null
        this.modalHostId = next
        if (next) this.modalHosts.get(next)?.(true)
      }
    }
  }

  isPrimaryHost(id: string): boolean {
    return this.modalHostId === id
  }

  async fetchStatus(silent = false): Promise<StatusPayload | null> {
    if (this.inFlightFetch) return this.inFlightFetch
    if (!silent) this.patch({ loading: true, error: null })
    this.inFlightFetch = this.request<{ ok: boolean; status?: StatusPayload; error?: string }>('GET', '/status')
      .then((res) => {
        if (res.ok && res.status) {
          this.applyStatus(res.status, { loading: false, error: null })
          return res.status
        }
        if (!silent) this.patch({ loading: false, error: res.error ?? '读取状态失败' })
        return null
      })
      .catch((err) => {
        if (!silent) this.patch({ loading: false, error: err instanceof Error ? err.message : String(err) })
        return null
      })
      .finally(() => {
        this.inFlightFetch = null
      })
    return this.inFlightFetch
  }

  async refreshQuota(accountId?: string): Promise<void> {
    const action = accountId ? `quota:${accountId}` : 'quota'
    await this.runAction(action, 'POST', '/accounts/refresh-quota', accountId ? { accountId, all: false } : { all: true })
  }

  async refreshModels(): Promise<void> {
    await this.runAction('models', 'POST', '/models/refresh')
  }

  async restartRuntime(accountId?: string): Promise<void> {
    const action = accountId ? `restart:${accountId}` : 'restart'
    await this.runAction(action, 'POST', '/runtime/restart', accountId ? { accountId } : {})
  }

  async updateConfig(patch: Record<string, unknown>): Promise<boolean> {
    this.patch({ busyAction: 'config', error: null })
    try {
      const res = await this.request<{ ok: boolean; status?: StatusPayload; error?: string }>('POST', '/config', patch)
      if (res.ok && res.status) {
        this.applyStatus(res.status, { busyAction: null, error: null })
        return true
      }
      this.patch({ busyAction: null, error: res.error ?? '保存设置失败' })
      return false
    } catch (err) {
      this.patch({ busyAction: null, error: err instanceof Error ? err.message : String(err) })
      return false
    }
  }

  async refreshEcosystem(): Promise<EcosystemSnapshot | null> {
    this.patch({ busyAction: 'ecosystem', error: null })
    try {
      const res = await this.request<{ ok: boolean; ecosystem?: EcosystemSnapshot; error?: string }>('POST', '/ecosystem')
      if (res.ok && res.ecosystem) {
        const cur = this.state.status
        this.patch({
          status: cur ? { ...cur, ecosystem: res.ecosystem } : cur,
          busyAction: null,
          error: null,
        })
        return res.ecosystem
      }
      this.patch({ busyAction: null, error: res.error ?? '扫描生态失败' })
      return null
    } catch (err) {
      this.patch({ busyAction: null, error: err instanceof Error ? err.message : String(err) })
      return null
    }
  }

  async syncEcosystem(): Promise<EcosystemSyncResult | null> {
    this.patch({ busyAction: 'sync-ecosystem', error: null })
    try {
      const res = await this.request<{ ok: boolean; sync?: EcosystemSyncResult; status?: StatusPayload; error?: string }>(
        'POST',
        '/ecosystem/sync',
      )
      if (res.ok && res.status) {
        this.applyStatus(res.status, { busyAction: null, error: null })
        return res.sync ?? null
      }
      this.patch({ busyAction: null, error: res.error ?? '同步生态失败' })
      return null
    } catch (err) {
      this.patch({ busyAction: null, error: err instanceof Error ? err.message : String(err) })
      return null
    }
  }

  // --- Phase 2 Multi-Account Pool Actions ---

  async addAccount(payload: {
    mode: AccountLoginMode
    alias?: string
    proxyUrl?: string
    apiKey?: string
    authJson?: string
    codexHome?: string
  }): Promise<{ ok: boolean; accountId?: string; login?: LoginSessionView; error?: string }> {
    this.patch({ busyAction: 'add-account', error: null })
    try {
      const res = await this.request<{
        ok: boolean
        accountId?: string
        login?: LoginSessionView
        status?: StatusPayload
        error?: string
      }>('POST', '/accounts/add', payload)
      if (res.ok && res.status) {
        this.applyStatus(res.status, { busyAction: null, error: null })
        return { ok: true, accountId: res.accountId, login: res.login }
      }
      const msg = res.error ?? '添加账号失败'
      this.patch({ busyAction: null, error: msg })
      return { ok: false, error: msg }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.patch({ busyAction: null, error: msg })
      return { ok: false, error: msg }
    }
  }

  async startAccountLogin(payload: {
    accountId: string
    mode: Exclude<AccountLoginMode, 'linkDir'>
    apiKey?: string
    authJson?: string
  }): Promise<{ ok: boolean; login?: LoginSessionView; error?: string }> {
    this.patch({ busyAction: `login:${payload.accountId}`, error: null })
    try {
      const res = await this.request<{
        ok: boolean
        login?: LoginSessionView
        status?: StatusPayload
        error?: string
      }>('POST', '/accounts/login', payload)
      if (res.ok && res.status) {
        this.applyStatus(res.status, { busyAction: null, error: null })
        return { ok: true, login: res.login }
      }
      const msg = res.error ?? '发起登录失败'
      this.patch({ busyAction: null, error: msg })
      return { ok: false, error: msg }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.patch({ busyAction: null, error: msg })
      return { ok: false, error: msg }
    }
  }

  async cancelAccountLogin(accountId: string, loginId?: string): Promise<void> {
    await this.runAction(`cancel:${accountId}`, 'POST', '/accounts/login/cancel', { accountId, loginId })
  }

  async logoutAccount(accountId: string): Promise<void> {
    await this.runAction(`logout:${accountId}`, 'POST', '/accounts/logout', { accountId })
  }

  async setActiveAccount(accountId: string): Promise<void> {
    await this.runAction(`use:${accountId}`, 'POST', '/accounts/use', { accountId })
  }

  async updateAccount(
    accountId: string,
    patch: { alias?: string; enabled?: boolean; proxyUrl?: string },
  ): Promise<boolean> {
    this.patch({ busyAction: `update:${accountId}`, error: null })
    try {
      const res = await this.request<{ ok: boolean; status?: StatusPayload; error?: string }>(
        'POST',
        '/accounts/update',
        { accountId, ...patch },
      )
      if (res.ok && res.status) {
        this.applyStatus(res.status, { busyAction: null, error: null })
        return true
      }
      this.patch({ busyAction: null, error: res.error ?? '更新账号失败' })
      return false
    } catch (err) {
      this.patch({ busyAction: null, error: err instanceof Error ? err.message : String(err) })
      return false
    }
  }

  async reorderAccounts(order: string[]): Promise<void> {
    await this.runAction('reorder', 'POST', '/accounts/reorder', { order })
  }

  async removeAccount(accountId: string): Promise<void> {
    await this.runAction(`remove:${accountId}`, 'POST', '/accounts/remove', { accountId })
  }

  async clearCooldown(accountId?: string): Promise<void> {
    await this.runAction(
      accountId ? `clear:${accountId}` : 'clear-all',
      'POST',
      '/accounts/clear-cooldown',
      accountId ? { accountId } : {},
    )
  }

  private async runAction(action: string, method: string, path: string, body?: unknown): Promise<void> {
    this.patch({ busyAction: action, error: null })
    try {
      const res = await this.request<{ ok: boolean; status?: StatusPayload; error?: string }>(method, path, body)
      if (res.ok && res.status) {
        this.applyStatus(res.status, { busyAction: null, error: null })
      } else {
        this.patch({ busyAction: null, error: res.error ?? '操作失败' })
      }
    } catch (err) {
      this.patch({ busyAction: null, error: err instanceof Error ? err.message : String(err) })
    }
  }

  private applyStatus(status: StatusPayload, extra: Partial<StoreState> = {}): void {
    this.patch({ ...extra, status })
    const hasPendingLogin = (status.activeLogins ?? []).some((l) => l.status === 'pending')
    if (hasPendingLogin) {
      this.startFastPoll()
    } else {
      this.stopFastPoll()
    }
  }

  private async request<T>(method: string, subPath: string, body?: unknown): Promise<T> {
    const init: RequestInit = {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    }
    const resp = await window.fetch(`${ROUTE_PREFIX}${subPath}`, init)
    const text = await resp.text()
    try {
      return JSON.parse(text) as T
    } catch {
      throw new Error(`HTTP ${resp.status}`)
    }
  }

  private patch(next: Partial<StoreState>): void {
    this.state = { ...this.state, ...next }
    for (const fn of this.listeners) fn()
  }

  private startBackgroundRefresh(): void {
    this.stopBackgroundRefresh()
    this.pollTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      void this.fetchStatus(true)
    }, 60_000)
  }

  private stopBackgroundRefresh(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }

  private startFastPoll(): void {
    if (this.fastPollTimer !== null) return
    this.fastPollTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      void this.fetchStatus(true)
    }, 2500)
  }

  private stopFastPoll(): void {
    if (this.fastPollTimer !== null) {
      clearInterval(this.fastPollTimer)
      this.fastPollTimer = null
    }
  }
}

export const codexStore = new CodexUiStore()

export function useCodexStatus(): StoreState {
  const [snap, setSnap] = useState<StoreState>(() => codexStore.snapshot)
  useEffect(() => {
    setSnap(codexStore.snapshot)
    return codexStore.subscribe(() => setSnap(codexStore.snapshot))
  }, [])
  return snap
}
