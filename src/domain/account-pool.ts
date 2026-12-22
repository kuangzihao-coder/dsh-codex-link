/**
 * Multi-account pool storage, isolated `CODEX_HOME` sandbox management,
 * quota-aware routing, cooldown/TOS circuit breaker, and failover tracking.
 * @module dsh-codex-link/domain/account-pool
 */

import { randomBytes } from 'node:crypto'
import { access, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  DEFAULT_ERROR_COOLDOWN_MS,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  PRIMARY_ACCOUNT_ID,
} from '../common/constants.ts'
import type {
  AccountInfo,
  AccountPoolSnapshot,
  AccountUsageStats,
  CooldownKind,
  PoolAccountView,
  QuotaSnapshot,
  RuntimeConfig,
} from '../common/types.ts'
import { resolveDefaultCodexHome } from '../runtime/env.ts'
import { emptyAccountInfo, emptyQuotaSnapshot } from './quota.ts'

export interface StoredAccountRecord {
  id: string
  alias: string
  isPrimary: boolean
  managedSandbox: boolean
  /** Empty string for primary means dynamically follow resolveDefaultCodexHome(config). */
  codexHome: string
  proxyUrl: string
  enabled: boolean
  order: number
  account: AccountInfo
  quota: QuotaSnapshot
  cooldownUntilMs: number | null
  cooldownReason: string | null
  cooldownKind: CooldownKind | null
  authRequired: boolean
  tosQuarantined: boolean
  stats: AccountUsageStats
  createdAtMs: number
}

interface PersistedPoolFile {
  version: number
  activeAccountId: string
  accounts: StoredAccountRecord[]
  lastFailover: AccountPoolSnapshot['lastFailover']
}

export type FailureClass = 'rate_limit' | 'auth' | 'tos' | 'network' | 'other'

export interface ClassifiedFailure {
  readonly kind: FailureClass
  readonly failoverAllowed: boolean
  readonly message: string
}

export function classifyCodexError(error: unknown, code?: string): ClassifiedFailure {
  const rawMsg = error instanceof Error ? error.message : String(error ?? '')
  const msg = rawMsg.toLowerCase()
  const c = (code ?? '').toUpperCase()

  // Hard TOS / ban / suspension circuit breaker — never auto-failover across pool to avoid cascade bans
  if (
    msg.includes('terms of service') ||
    msg.includes('tos violation') ||
    msg.includes('account suspended') ||
    msg.includes('account deactivated') ||
    msg.includes('account banned') ||
    msg.includes('policy violation') ||
    msg.includes('organization has been deactivated')
  ) {
    return {
      kind: 'tos',
      failoverAllowed: false,
      message: rawMsg || '检测到账号风控/封禁状态，已触发安全熔断并停止自动切号',
    }
  }

  // Rate limit / usage limit / 429
  if (
    c === 'RATE_LIMIT' ||
    msg.includes('rate limit') ||
    msg.includes('rate_limit') ||
    msg.includes('usage limit') ||
    msg.includes('quota exceeded') ||
    msg.includes('too many requests') ||
    msg.includes('429') ||
    msg.includes('hit your usage limit') ||
    msg.includes('reached your usage limit')
  ) {
    return {
      kind: 'rate_limit',
      failoverAllowed: true,
      message: rawMsg || '已触发 Codex 限流',
    }
  }

  // Explicit auth failure / invalid key / expired login
  if (
    c === 'AUTH' ||
    msg.includes('unauthorized') ||
    msg.includes('invalid api key') ||
    msg.includes('invalid_api_key') ||
    msg.includes('authentication failed') ||
    msg.includes('not logged in') ||
    msg.includes('requires login') ||
    msg.includes('codex login') ||
    msg.includes('token expired') ||
    msg.includes('refresh_token_reused') ||
    msg.includes('401')
  ) {
    return {
      kind: 'auth',
      failoverAllowed: true,
      message: rawMsg || '账号登录态失效，需要重新登录',
    }
  }

  // Transient network / proxy / timeout errors — jitter-safe, never mark authRequired
  if (
    msg.includes('econnreset') ||
    msg.includes('econnrefused') ||
    msg.includes('etimedout') ||
    msg.includes('enotfound') ||
    msg.includes('eai_again') ||
    msg.includes('socket hang up') ||
    msg.includes('network') ||
    msg.includes('fetch failed') ||
    msg.includes('proxy') ||
    msg.includes('超时')
  ) {
    return {
      kind: 'network',
      failoverAllowed: false,
      message: rawMsg || '网络连接抖动',
    }
  }

  return {
    kind: 'other',
    failoverAllowed: false,
    message: rawMsg || 'Codex 请求失败',
  }
}

export function generateAccountId(): string {
  return `acc_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`
}

function defaultStats(): AccountUsageStats {
  return { requests: 0, failures: 0, lastUsedAtMs: null, lastSuccessAtMs: null }
}

function createPrimaryRecord(): StoredAccountRecord {
  return {
    id: PRIMARY_ACCOUNT_ID,
    alias: '主账号',
    isPrimary: true,
    managedSandbox: false,
    codexHome: '',
    proxyUrl: '',
    enabled: true,
    order: 0,
    account: emptyAccountInfo(null),
    quota: emptyQuotaSnapshot(null),
    cooldownUntilMs: null,
    cooldownReason: null,
    cooldownKind: null,
    authRequired: false,
    tosQuarantined: false,
    stats: defaultStats(),
    createdAtMs: Date.now(),
  }
}

function normalizeStoredRecord(raw: unknown, fallbackOrder: number): StoredAccountRecord | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : ''
  if (!id) return null
  const isPrimary = id === PRIMARY_ACCOUNT_ID || r.isPrimary === true
  const rawStats = (typeof r.stats === 'object' && r.stats !== null ? r.stats : {}) as Record<string, unknown>
  const rawAcc = (typeof r.account === 'object' && r.account !== null ? r.account : {}) as Partial<AccountInfo>
  const rawQuota = (typeof r.quota === 'object' && r.quota !== null ? r.quota : {}) as Partial<QuotaSnapshot>
  const ck = r.cooldownKind
  const cooldownKind: CooldownKind | null =
    ck === 'rate_limit' || ck === 'auth' || ck === 'tos' || ck === 'error' ? ck : null

  return {
    id: isPrimary ? PRIMARY_ACCOUNT_ID : id,
    alias: typeof r.alias === 'string' && r.alias.trim() ? r.alias.trim() : isPrimary ? '主账号' : id,
    isPrimary,
    managedSandbox: isPrimary ? false : r.managedSandbox === true,
    codexHome: isPrimary ? '' : typeof r.codexHome === 'string' ? r.codexHome.trim() : '',
    proxyUrl: typeof r.proxyUrl === 'string' ? r.proxyUrl.trim() : '',
    enabled: typeof r.enabled === 'boolean' ? r.enabled : true,
    order: typeof r.order === 'number' && Number.isFinite(r.order) ? Math.trunc(r.order) : fallbackOrder,
    account: {
      ...emptyAccountInfo(null),
      ...rawAcc,
    },
    quota: {
      ...emptyQuotaSnapshot(null),
      ...rawQuota,
    },
    cooldownUntilMs: typeof r.cooldownUntilMs === 'number' && Number.isFinite(r.cooldownUntilMs) ? r.cooldownUntilMs : null,
    cooldownReason: typeof r.cooldownReason === 'string' ? r.cooldownReason : null,
    cooldownKind,
    authRequired: r.authRequired === true,
    tosQuarantined: r.tosQuarantined === true,
    stats: {
      requests: typeof rawStats.requests === 'number' ? rawStats.requests : 0,
      failures: typeof rawStats.failures === 'number' ? rawStats.failures : 0,
      lastUsedAtMs: typeof rawStats.lastUsedAtMs === 'number' ? rawStats.lastUsedAtMs : null,
      lastSuccessAtMs: typeof rawStats.lastSuccessAtMs === 'number' ? rawStats.lastSuccessAtMs : null,
    },
    createdAtMs: typeof r.createdAtMs === 'number' ? r.createdAtMs : Date.now(),
  }
}

export function validateAuthJsonText(rawText: string): { valid: true; normalized: string } | { valid: false; error: string } {
  const trimmed = rawText.trim()
  if (!trimmed) return { valid: false, error: 'auth.json 内容不能为空' }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { valid: false, error: 'auth.json 不是合法的 JSON 格式' }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { valid: false, error: 'auth.json 顶层必须是 JSON 对象' }
  }
  const obj = parsed as Record<string, unknown>
  const hasApiKey = typeof obj.OPENAI_API_KEY === 'string' && obj.OPENAI_API_KEY.trim().length > 0
  const tokens = typeof obj.tokens === 'object' && obj.tokens !== null ? (obj.tokens as Record<string, unknown>) : null
  const hasTokens =
    tokens !== null &&
    (typeof tokens.access_token === 'string' ||
      typeof tokens.refresh_token === 'string' ||
      typeof tokens.id_token === 'string')
  if (!hasApiKey && !hasTokens) {
    return { valid: false, error: 'auth.json 缺少有效的 tokens 或 OPENAI_API_KEY 字段' }
  }
  return { valid: true, normalized: JSON.stringify(parsed, null, 2) + '\n' }
}

export interface AccountPoolDeps {
  readonly dataDir: string
  readonly getConfig: () => RuntimeConfig
  readonly log?: (msg: string) => void
}

export interface RuntimeInfoLookup {
  (accountId: string): { running: boolean; pid: number | null; activeSessions: number; lastError: string | null }
}

export class AccountPool {
  private readonly filePath: string
  private readonly backupPath: string
  private readonly accountsRootDir: string
  private accounts: StoredAccountRecord[] = [createPrimaryRecord()]
  private _activeAccountId = PRIMARY_ACCOUNT_ID
  private lastFailover: AccountPoolSnapshot['lastFailover'] = null
  private readonly listeners = new Set<() => void>()
  private saveTimer: NodeJS.Timeout | null = null

  constructor(private readonly deps: AccountPoolDeps) {
    this.filePath = join(deps.dataDir, 'accounts.json')
    this.backupPath = join(deps.dataDir, 'accounts.json.last-good')
    this.accountsRootDir = join(deps.dataDir, 'accounts')
  }

  get activeAccountId(): string {
    return this._activeAccountId
  }

  get sandboxesDir(): string {
    return this.accountsRootDir
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  async load(): Promise<void> {
    const loaded = (await this.tryReadPoolFile(this.filePath)) ?? (await this.tryReadPoolFile(this.backupPath))
    if (loaded) {
      const normalized: StoredAccountRecord[] = []
      const seen = new Set<string>()
      for (let i = 0; i < loaded.accounts.length; i++) {
        const rec = normalizeStoredRecord(loaded.accounts[i], i)
        if (rec && !seen.has(rec.id)) {
          seen.add(rec.id)
          normalized.push(rec)
        }
      }
      if (!seen.has(PRIMARY_ACCOUNT_ID)) {
        normalized.unshift(createPrimaryRecord())
      }
      normalized.sort((a, b) => a.order - b.order)
      this.renumber(normalized)
      this.accounts = normalized
      this._activeAccountId = this.accounts.some((a) => a.id === loaded.activeAccountId)
        ? loaded.activeAccountId
        : PRIMARY_ACCOUNT_ID
      this.lastFailover = loaded.lastFailover ?? null
    } else {
      this.accounts = [createPrimaryRecord()]
      this._activeAccountId = PRIMARY_ACCOUNT_ID
    }
    this.expireStaleCooldowns()
  }

  private async tryReadPoolFile(path: string): Promise<PersistedPoolFile | null> {
    try {
      const raw = await readFile(path, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedPoolFile>
      if (parsed && Array.isArray(parsed.accounts)) {
        return {
          version: typeof parsed.version === 'number' ? parsed.version : 1,
          activeAccountId: typeof parsed.activeAccountId === 'string' ? parsed.activeAccountId : PRIMARY_ACCOUNT_ID,
          accounts: parsed.accounts,
          lastFailover: parsed.lastFailover ?? null,
        }
      }
    } catch {
      // ignore missing/corrupt file and fallback
    }
    return null
  }

  list(): readonly StoredAccountRecord[] {
    this.expireStaleCooldowns()
    return this.accounts
  }

  get(accountId: string): StoredAccountRecord | undefined {
    this.expireStaleCooldowns()
    return this.accounts.find((a) => a.id === accountId)
  }

  getActive(): StoredAccountRecord {
    return this.get(this._activeAccountId) ?? this.accounts[0] ?? createPrimaryRecord()
  }

  /** Resolves an account by exact id, `#N` 1-based index, alias, or masked email. */
  resolveAccountRef(ref: string): StoredAccountRecord | undefined {
    const trimmed = ref.trim()
    if (!trimmed) return undefined
    const direct = this.accounts.find((a) => a.id === trimmed)
    if (direct) return direct
    const idxMatch = trimmed.match(/^#?(\d+)$/)
    if (idxMatch) {
      const idx = Number(idxMatch[1]) - 1
      if (idx >= 0 && idx < this.accounts.length) return this.accounts[idx]
    }
    const lower = trimmed.toLowerCase()
    return this.accounts.find(
      (a) =>
        a.alias.toLowerCase() === lower ||
        (a.account.emailMasked && a.account.emailMasked.toLowerCase() === lower),
    )
  }

  resolveCodexHome(accountId: string): string {
    const rec = this.get(accountId)
    const cfg = this.deps.getConfig()
    if (!rec || rec.isPrimary || !rec.codexHome) {
      return resolveDefaultCodexHome(cfg)
    }
    return rec.codexHome
  }

  resolveProxyUrl(accountId: string): string {
    const rec = this.get(accountId)
    return rec?.proxyUrl?.trim() || this.deps.getConfig().proxyUrl.trim()
  }

  async createSandboxAccount(opts: {
    alias?: string
    proxyUrl?: string
  }): Promise<StoredAccountRecord> {
    const id = generateAccountId()
    const sandboxDir = join(this.accountsRootDir, id)
    await mkdir(sandboxDir, { recursive: true, mode: 0o700 })
    const nextNum = this.accounts.length + 1
    const rec: StoredAccountRecord = {
      id,
      alias: opts.alias?.trim() || `账号 #${nextNum}`,
      isPrimary: false,
      managedSandbox: true,
      codexHome: sandboxDir,
      proxyUrl: opts.proxyUrl?.trim() ?? '',
      enabled: true,
      order: this.accounts.length,
      account: emptyAccountInfo(sandboxDir),
      quota: emptyQuotaSnapshot(null),
      cooldownUntilMs: null,
      cooldownReason: null,
      cooldownKind: null,
      authRequired: true,
      tosQuarantined: false,
      stats: defaultStats(),
      createdAtMs: Date.now(),
    }
    this.accounts.push(rec)
    this.renumber(this.accounts)
    await this.flush()
    this.emitChange()
    return rec
  }

  async linkExternalDirectory(opts: {
    codexHome: string
    alias?: string
    proxyUrl?: string
  }): Promise<StoredAccountRecord> {
    const rawDir = opts.codexHome.trim()
    if (!rawDir || !isAbsolute(rawDir)) {
      throw new Error('请填写有效的绝对目录路径（例如 /home/user/.codex-work）')
    }
    const resolvedDir = resolve(rawDir)
    const st = await stat(resolvedDir).catch(() => null)
    if (!st || !st.isDirectory()) {
      throw new Error(`目录不存在或不可访问：${resolvedDir}`)
    }
    const existing = this.accounts.find((a) => resolve(this.resolveCodexHome(a.id)) === resolvedDir)
    if (existing) {
      throw new Error(`该目录已绑定至账号「${existing.alias}」(${existing.id})`)
    }
    const id = generateAccountId()
    const nextNum = this.accounts.length + 1
    const rec: StoredAccountRecord = {
      id,
      alias: opts.alias?.trim() || `外部目录 #${nextNum}`,
      isPrimary: false,
      managedSandbox: false,
      codexHome: resolvedDir,
      proxyUrl: opts.proxyUrl?.trim() ?? '',
      enabled: true,
      order: this.accounts.length,
      account: emptyAccountInfo(resolvedDir),
      quota: emptyQuotaSnapshot(null),
      cooldownUntilMs: null,
      cooldownReason: null,
      cooldownKind: null,
      authRequired: false,
      tosQuarantined: false,
      stats: defaultStats(),
      createdAtMs: Date.now(),
    }
    this.accounts.push(rec)
    this.renumber(this.accounts)
    await this.flush()
    this.emitChange()
    return rec
  }

  async writeAuthJsonToAccount(accountId: string, rawJson: string): Promise<void> {
    const rec = this.get(accountId)
    if (!rec) throw new Error(`账号不存在: ${accountId}`)
    const check = validateAuthJsonText(rawJson)
    if (!check.valid) throw new Error(check.error)

    const dir = this.resolveCodexHome(accountId)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const authPath = join(dir, 'auth.json')
    const bakPath = join(dir, 'auth.json.bak')
    try {
      await access(authPath)
      await copyFile(authPath, bakPath)
    } catch {
      // first write
    }
    const tmp = `${authPath}.${Date.now()}.tmp`
    await writeFile(tmp, check.normalized, { mode: 0o600 })
    await rename(tmp, authPath)
    rec.authRequired = false
    rec.cooldownUntilMs = null
    rec.cooldownReason = null
    rec.cooldownKind = null
    await this.flush()
    this.emitChange()
  }

  async updateAccount(
    accountId: string,
    patch: { alias?: string; enabled?: boolean; proxyUrl?: string },
  ): Promise<{ record: StoredAccountRecord; proxyChanged: boolean }> {
    const rec = this.get(accountId)
    if (!rec) throw new Error(`账号不存在: ${accountId}`)
    let proxyChanged = false
    if (typeof patch.alias === 'string' && patch.alias.trim()) {
      rec.alias = patch.alias.trim().slice(0, 48)
    }
    if (typeof patch.enabled === 'boolean') {
      rec.enabled = patch.enabled
      if (!rec.enabled && this._activeAccountId === rec.id) {
        const replacement = this.accounts.find((a) => a.id !== rec.id && a.enabled)
        if (replacement) this._activeAccountId = replacement.id
      }
    }
    if (typeof patch.proxyUrl === 'string') {
      const nextProxy = patch.proxyUrl.trim()
      if (nextProxy !== rec.proxyUrl) {
        rec.proxyUrl = nextProxy
        proxyChanged = true
      }
    }
    await this.flush()
    this.emitChange()
    return { record: rec, proxyChanged }
  }

  async setActiveAccount(accountId: string): Promise<StoredAccountRecord> {
    const rec = this.get(accountId)
    if (!rec) throw new Error(`账号不存在: ${accountId}`)
    if (!rec.enabled) {
      rec.enabled = true
    }
    this._activeAccountId = rec.id
    await this.flush()
    this.emitChange()
    return rec
  }

  async reorder(orderIds: readonly string[]): Promise<void> {
    const byId = new Map(this.accounts.map((a) => [a.id, a]))
    const next: StoredAccountRecord[] = []
    for (const id of orderIds) {
      const rec = byId.get(id)
      if (rec) {
        next.push(rec)
        byId.delete(id)
      }
    }
    for (const leftover of byId.values()) next.push(leftover)
    this.renumber(next)
    this.accounts = next
    await this.flush()
    this.emitChange()
  }

  async removeAccount(accountId: string): Promise<{ removedSandboxDir: string | null }> {
    const idx = this.accounts.findIndex((a) => a.id === accountId)
    if (idx === -1) throw new Error(`账号不存在: ${accountId}`)
    const rec = this.accounts[idx]!
    if (rec.isPrimary) {
      throw new Error('主账号不可删除；如需暂停使用，请点击「停用」。')
    }
    this.accounts.splice(idx, 1)
    this.renumber(this.accounts)
    if (this._activeAccountId === accountId) {
      this._activeAccountId = this.accounts.find((a) => a.enabled)?.id ?? PRIMARY_ACCOUNT_ID
    }
    await this.flush()
    this.emitChange()

    let removedSandboxDir: string | null = null
    if (rec.managedSandbox && rec.codexHome) {
      const rootAbs = resolve(this.accountsRootDir)
      const targetAbs = resolve(rec.codexHome)
      const rel = relative(rootAbs, targetAbs)
      // Strict guard: only remove directories strictly inside <dataDir>/accounts/
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
        try {
          await rm(targetAbs, { recursive: true, force: true })
          removedSandboxDir = targetAbs
        } catch (err) {
          this.deps.log?.(`failed to clean sandbox dir ${targetAbs}: ${String(err)}`)
        }
      }
    }
    return { removedSandboxDir }
  }

  updateAccountIdentity(accountId: string, info: AccountInfo, explicitUnauth = false): void {
    const rec = this.get(accountId)
    if (!rec) return
    rec.account = info
    if (info.authenticated) {
      rec.authRequired = false
      if (rec.cooldownKind === 'auth') {
        rec.cooldownUntilMs = null
        rec.cooldownReason = null
        rec.cooldownKind = null
      }
    } else if (explicitUnauth) {
      rec.authRequired = true
    }
    this.scheduleSave()
    this.emitChange()
  }

  updateAccountQuota(accountId: string, quota: QuotaSnapshot): void {
    const rec = this.get(accountId)
    if (!rec) return
    rec.quota = quota
    if (quota.rateLimitReached) {
      const resetMs = this.deriveRateLimitCooldownMs(rec)
      if (!rec.cooldownUntilMs || rec.cooldownKind === 'rate_limit') {
        rec.cooldownUntilMs = resetMs
        rec.cooldownKind = 'rate_limit'
        rec.cooldownReason = 'Codex 订阅额度已达上限，等待窗口重置'
      }
    } else if (rec.cooldownKind === 'rate_limit' && quota.source !== 'none' && !quota.error) {
      // Fresh quota readout confirms window reset and usage allowed again
      const fiveOk = !quota.fiveHours || quota.fiveHours.remainingPercent > 0
      const weekOk = !quota.weekly || quota.weekly.remainingPercent > 0
      if (fiveOk && weekOk) {
        rec.cooldownUntilMs = null
        rec.cooldownReason = null
        rec.cooldownKind = null
      }
    }
    this.scheduleSave()
    this.emitChange()
  }

  recordSuccess(accountId: string): void {
    const rec = this.get(accountId)
    if (!rec) return
    const now = Date.now()
    rec.stats.requests += 1
    rec.stats.lastUsedAtMs = now
    rec.stats.lastSuccessAtMs = now
    if (rec.cooldownKind === 'error') {
      rec.cooldownUntilMs = null
      rec.cooldownReason = null
      rec.cooldownKind = null
    }
    this.scheduleSave()
    this.emitChange()
  }

  recordFailure(accountId: string, failure: ClassifiedFailure): void {
    const rec = this.get(accountId)
    if (!rec) return
    const now = Date.now()
    rec.stats.requests += 1
    rec.stats.failures += 1
    rec.stats.lastUsedAtMs = now

    if (failure.kind === 'tos') {
      rec.tosQuarantined = true
      rec.cooldownKind = 'tos'
      rec.cooldownReason = failure.message
      rec.cooldownUntilMs = null
    } else if (failure.kind === 'rate_limit') {
      rec.cooldownKind = 'rate_limit'
      rec.cooldownReason = failure.message
      rec.cooldownUntilMs = this.deriveRateLimitCooldownMs(rec)
    } else if (failure.kind === 'auth') {
      rec.authRequired = true
      rec.cooldownKind = 'auth'
      rec.cooldownReason = failure.message
      rec.cooldownUntilMs = null
    } else if (failure.kind === 'other') {
      rec.cooldownKind = 'error'
      rec.cooldownReason = failure.message
      rec.cooldownUntilMs = now + DEFAULT_ERROR_COOLDOWN_MS
    }
    // Note: failure.kind === 'network' is intentionally jitter-safe (no authRequired, no cooldown)
    this.scheduleSave()
    this.emitChange()
  }

  recordFailover(fromAccountId: string, toAccountId: string, reason: string): void {
    this.lastFailover = {
      atMs: Date.now(),
      fromAccountId,
      toAccountId,
      reason,
    }
    this._activeAccountId = toAccountId
    this.scheduleSave()
    this.emitChange()
  }

  async clearCooldown(accountId?: string): Promise<void> {
    const targets = accountId ? this.accounts.filter((a) => a.id === accountId) : this.accounts
    for (const rec of targets) {
      rec.cooldownUntilMs = null
      rec.cooldownReason = null
      rec.cooldownKind = null
      rec.tosQuarantined = false
      if (rec.account.authenticated) {
        rec.authRequired = false
      }
      if (rec.quota.rateLimitReached) {
        rec.quota = { ...rec.quota, rateLimitReached: false, ordinaryUsageAllowed: true }
      }
    }
    await this.flush()
    this.emitChange()
  }

  isInCooldown(rec: StoredAccountRecord, nowMs = Date.now()): boolean {
    if (rec.tosQuarantined) return true
    if (rec.cooldownKind === 'auth' && rec.authRequired) return true
    if (rec.cooldownUntilMs !== null && rec.cooldownUntilMs > nowMs) return true
    return false
  }

  isBelowAutoSwitchThreshold(rec: StoredAccountRecord, threshold: number): boolean {
    if (threshold <= 0) return false
    if (rec.account.type !== 'chatgpt') return false
    const q = rec.quota
    if (q.fiveHours && q.fiveHours.remainingPercent <= threshold) return true
    if (q.weekly && q.weekly.remainingPercent <= threshold) return true
    return false
  }

  isEligible(rec: StoredAccountRecord, opts?: { excludeIds?: ReadonlySet<string>; ignoreThreshold?: boolean; nowMs?: number }): boolean {
    const nowMs = opts?.nowMs ?? Date.now()
    if (!rec.enabled) return false
    if (opts?.excludeIds?.has(rec.id)) return false
    if (rec.tosQuarantined) return false
    if (rec.authRequired && !rec.account.authenticated) return false
    if (this.isInCooldown(rec, nowMs)) return false
    if (rec.quota.rateLimitReached) return false
    const cfg = this.deps.getConfig()
    if (!opts?.ignoreThreshold && this.isBelowAutoSwitchThreshold(rec, cfg.autoSwitchBelowPercent)) return false
    return true
  }

  /**
   * Computes ordered candidate accounts for the next request according to `poolPolicy`,
   * optional sticky session affinity, and `apiKeyFallback`.
   */
  rankCandidates(opts?: {
    preferredAccountId?: string | null
    excludeIds?: ReadonlySet<string>
    nowMs?: number
  }): StoredAccountRecord[] {
    this.expireStaleCooldowns(opts?.nowMs)
    const nowMs = opts?.nowMs ?? Date.now()
    const cfg = this.deps.getConfig()
    const exclude = opts?.excludeIds ?? new Set<string>()

    // Pass 1: strictly eligible accounts (above autoSwitchBelowPercent)
    let eligible = this.accounts.filter((a) => this.isEligible(a, { excludeIds: exclude, ignoreThreshold: false, nowMs }))
    // Pass 2: if all ChatGPT accounts are below low-quota threshold (but not at 0% / cooldown), allow them as fallback
    if (eligible.length === 0 && cfg.autoSwitchBelowPercent > 0) {
      eligible = this.accounts.filter((a) => this.isEligible(a, { excludeIds: exclude, ignoreThreshold: true, nowMs }))
    }
    if (eligible.length === 0) return []

    const sortBucket = (list: StoredAccountRecord[]): StoredAccountRecord[] => {
      const copy = [...list]
      switch (cfg.poolPolicy) {
        case 'highest_quota':
          copy.sort((a, b) => this.headroomScore(b) - this.headroomScore(a) || a.order - b.order)
          break
        case 'expiry_first':
          copy.sort((a, b) => this.expiryScore(a, nowMs) - this.expiryScore(b, nowMs) || a.order - b.order)
          break
        case 'round_robin':
          copy.sort((a, b) => (a.stats.lastUsedAtMs ?? 0) - (b.stats.lastUsedAtMs ?? 0) || a.order - b.order)
          break
        case 'manual_order':
        default:
          copy.sort((a, b) => {
            const aActive = a.id === this._activeAccountId ? 0 : 1
            const bActive = b.id === this._activeAccountId ? 0 : 1
            return aActive - bActive || a.order - b.order
          })
          break
      }
      return copy
    }

    let ordered: StoredAccountRecord[]
    if (cfg.apiKeyFallback === 'after_chatgpt') {
      const subscription = eligible.filter((a) => a.account.type !== 'apiKey')
      const apiKeys = eligible.filter((a) => a.account.type === 'apiKey')
      ordered = [...sortBucket(subscription), ...sortBucket(apiKeys)]
    } else {
      ordered = sortBucket(eligible)
    }

    // Sticky session affinity: if session already had a healthy bound account and policy is manual_order
    // (or the bound account is still active), keep it first to preserve Codex thread/resume & KV cache.
    if (opts?.preferredAccountId) {
      const prefIdx = ordered.findIndex((a) => a.id === opts.preferredAccountId)
      if (prefIdx > 0) {
        // Under manual_order, if the user explicitly switched activeAccountId elsewhere, respect the new activeAccountId
        // only when preferred !== activeAccountId? Wait: if user clicked "设为当前" on Account #2,
        // they expect subsequent turns to use Account #2! So only pin preferred if it's active or policy isn't manual_order.
        const keepPreferred =
          cfg.poolPolicy !== 'manual_order' || opts.preferredAccountId === this._activeAccountId
        if (keepPreferred) {
          const [pref] = ordered.splice(prefIdx, 1)
          if (pref) ordered.unshift(pref)
        }
      }
    }

    return ordered
  }

  selectNextAccount(opts?: { preferredAccountId?: string | null; excludeIds?: ReadonlySet<string> }): StoredAccountRecord | null {
    const ranked = this.rankCandidates(opts)
    return ranked[0] ?? null
  }

  buildSnapshot(lookupRuntime: RuntimeInfoLookup): AccountPoolSnapshot {
    this.expireStaleCooldowns()
    const cfg = this.deps.getConfig()
    const ranked = this.rankCandidates()
    const predictedNextId = ranked[0]?.id ?? null

    const views: PoolAccountView[] = this.accounts.map((a) => ({
      id: a.id,
      alias: a.alias,
      isPrimary: a.isPrimary,
      managedSandbox: a.managedSandbox,
      codexHome: this.resolveCodexHome(a.id),
      proxyUrl: a.proxyUrl,
      enabled: a.enabled,
      order: a.order,
      isActive: a.id === this._activeAccountId,
      isPredictedNext: a.id === predictedNextId,
      account: { ...a.account, codexHome: this.resolveCodexHome(a.id) },
      quota: { ...a.quota },
      cooldownUntilMs: a.cooldownUntilMs,
      cooldownReason: a.cooldownReason,
      cooldownKind: a.cooldownKind,
      authRequired: a.authRequired,
      tosQuarantined: a.tosQuarantined,
      stats: { ...a.stats },
      runtime: lookupRuntime(a.id),
    }))

    const enabledCount = views.filter((v) => v.enabled).length
    const healthyCount = this.accounts.filter((a) => this.isEligible(a, { ignoreThreshold: true })).length

    return {
      activeAccountId: this._activeAccountId,
      predictedNextAccountId: predictedNextId,
      policy: cfg.poolPolicy,
      autoFailover: cfg.autoFailover,
      totalCount: views.length,
      enabledCount,
      healthyCount,
      accounts: views,
      lastFailover: this.lastFailover,
    }
  }

  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    const payload: PersistedPoolFile = {
      version: 1,
      activeAccountId: this._activeAccountId,
      accounts: this.accounts,
      lastFailover: this.lastFailover,
    }
    try {
      await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 })
      const serialized = JSON.stringify(payload, null, 2) + '\n'
      const tmp = `${this.filePath}.${Date.now()}.tmp`
      await writeFile(tmp, serialized, { mode: 0o600 })
      try {
        await access(this.filePath)
        await copyFile(this.filePath, this.backupPath)
      } catch {
        // first save
      }
      await rename(tmp, this.filePath)
    } catch (err) {
      this.deps.log?.(`failed to persist accounts.json: ${String(err)}`)
    }
  }

  private expireStaleCooldowns(nowMs = Date.now()): void {
    let changed = false
    for (const rec of this.accounts) {
      if (rec.cooldownUntilMs !== null && rec.cooldownUntilMs <= nowMs) {
        rec.cooldownUntilMs = null
        rec.cooldownReason = null
        rec.cooldownKind = null
        if (rec.quota.rateLimitReached) {
          rec.quota = { ...rec.quota, rateLimitReached: false, ordinaryUsageAllowed: true }
        }
        changed = true
      }
    }
    if (changed) {
      this.scheduleSave()
    }
  }

  private deriveRateLimitCooldownMs(rec: StoredAccountRecord): number {
    const now = Date.now()
    const five = rec.quota.fiveHours
    const week = rec.quota.weekly
    // Prefer the exhausted window's reset time when known
    if (week && week.remainingPercent <= 0 && week.resetsAtSec && week.resetsAtSec * 1000 > now) {
      return week.resetsAtSec * 1000
    }
    if (five && five.resetsAtSec && five.resetsAtSec * 1000 > now) {
      return five.resetsAtSec * 1000
    }
    return now + DEFAULT_RATE_LIMIT_COOLDOWN_MS
  }

  private headroomScore(rec: StoredAccountRecord): number {
    if (rec.account.type === 'apiKey') return 100
    const five = rec.quota.fiveHours?.remainingPercent
    const week = rec.quota.weekly?.remainingPercent
    if (five !== undefined && week !== undefined) return Math.min(five, week) * 0.7 + five * 0.3
    if (five !== undefined) return five
    if (week !== undefined) return week
    // Unknown quota yet: give moderate neutral score (50) so probed high-quota accounts win over unprobed
    return rec.account.authenticated ? 50 : 10
  }

  private expiryScore(rec: StoredAccountRecord, nowMs: number): number {
    const resetsAtSec = rec.quota.fiveHours?.resetsAtSec
    if (resetsAtSec && resetsAtSec * 1000 > nowMs) {
      return resetsAtSec * 1000
    }
    // Accounts with no active reset clock (untouched 5h window) go after active expiring windows
    return Number.MAX_SAFE_INTEGER - this.headroomScore(rec)
  }

  private renumber(list: StoredAccountRecord[]): void {
    for (let i = 0; i < list.length; i++) {
      list[i]!.order = i
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      void this.flush()
    }, 350)
    this.saveTimer.unref?.()
  }

  private emitChange(): void {
    for (const fn of this.listeners) {
      try {
        fn()
      } catch {
        // isolate subscriber errors
      }
    }
  }
}
