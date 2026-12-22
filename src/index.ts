/**
 * Host composition root for `dsh-codex-link`.
 * Wires AccountPool, per-account CodexRpcPool, AccountLoginManager, QuotaService,
 * CodexModelCatalog, EcosystemService + Whitelist Sync, native `/model` LlmAdapter
 * with auto-failover, `codex_tool`, HTTP routes, and `/codex` slash commands.
 * @module dsh-codex-link
 */

import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AdapterRegistrationHandle } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { DATA_DIR_NAME, PLUGIN_NAME, PRIMARY_ACCOUNT_ID, PROVIDER_ID, TOOL_NAME } from './common/constants.ts'
import type { AccountPoolSnapshot, RuntimeConfig, StatusPayload } from './common/types.ts'
import { AccountLoginManager } from './domain/account-login.ts'
import { AccountPool } from './domain/account-pool.ts'
import { ConfigStore } from './domain/config-store.ts'
import { EcosystemService } from './domain/ecosystem.ts'
import { syncEcosystemToPool, syncPrimaryEcosystemToAccount } from './domain/ecosystem-sync.ts'
import { CodexModelCatalog } from './domain/model-catalog.ts'
import { QuotaService } from './domain/quota.ts'
import { SessionStore } from './domain/session-store.ts'
import { CodexLinkAdapter } from './provider/adapter.ts'
import type { AskApprovalParams } from './provider/codex-session.ts'
import { createCodexTool } from './provider/codex-tool.ts'
import { CodexSessionManager } from './provider/session-manager.ts'
import { resolveCodexBinary } from './runtime/env.ts'
import { sweepStaleMedia } from './runtime/media.ts'
import type { ImageRef } from './runtime/media.ts'
import { CodexRpcPool } from './runtime/rpc-pool.ts'
import { createCodexCommand } from './transport/commands.ts'
import type { DshCommandDefinition } from './transport/commands.ts'
import { registerHttpRoutes } from './transport/http-routes.ts'
import type { AddAccountRequest, AccountLoginRequest, DshConnection, DshWebServer } from './transport/http-routes.ts'

declare const __DSH_CODEX_LINK_VERSION__: string | undefined

declare module '@deepseek-ai/cordis' {
  interface Context {
    dshHomePath?: (...segments: string[]) => string
    attachments?: { readImage(ref: ImageRef, signal?: AbortSignal): Promise<{ data: Uint8Array }> }
    webServer?: DshWebServer
    connection?: DshConnection
    commands?: { register(def: DshCommandDefinition): (() => void) | void }
  }
}

export const name = PLUGIN_NAME
export const inject = ['llm', 'agents', 'tools'] as const

const RESTART_REQUIRED_KEYS = new Set(['codexBin', 'codexHome', 'proxyUrl'])
const MODEL_LIST_KEYS = new Set(['selectedModels', 'defaultEffort', 'contextWindowMode'])

function computeHealth(
  cfg: RuntimeConfig,
  pool: AccountPoolSnapshot,
  activeAccount: StatusPayload['account'],
  activeQuota: StatusPayload['quota'],
  runtimeError: string | null,
): { health: StatusPayload['health']; reason: string | null } {
  if (!cfg.enabled) return { health: 'warn', reason: '插件已在配置中停用' }

  const activeView = pool.accounts.find((a) => a.id === pool.activeAccountId)
  const anyTos = pool.accounts.find((a) => a.tosQuarantined)
  if (anyTos && pool.healthyCount === 0) {
    return { health: 'error', reason: `账号「${anyTos.alias}」已触发风控隔离，请检查后手动处理` }
  }

  if (pool.enabledCount === 0) {
    return { health: 'warn', reason: '号池中所有账号均已停用，请至少启用一个账号' }
  }

  if (pool.healthyCount === 0) {
    if (runtimeError) return { health: 'error', reason: runtimeError }
    if (!activeAccount.authenticated) {
      return { health: 'error', reason: activeAccount.error ?? '尚未登录 Codex，可在控制台发起设备码登录或导入凭据' }
    }
    return { health: 'warn', reason: '号池中所有启用账号均处于限流冷却中，请等待窗口重置或添加备用账号' }
  }

  // Active account itself has an issue, while backup account(s) are healthy
  if (activeView && (activeView.cooldownUntilMs || activeView.quota.rateLimitReached || activeView.authRequired)) {
    const nextView = pool.accounts.find((a) => a.id === pool.predictedNextAccountId)
    if (nextView && nextView.id !== activeView.id) {
      return {
        health: 'warn',
        reason: `当前主用「${activeView.alias}」冷却/不可用，下轮将自动调度至「${nextView.alias}」`,
      }
    }
  }

  if (runtimeError && !activeAccount.authenticated) {
    return { health: 'error', reason: runtimeError }
  }

  if (!activeAccount.authenticated && pool.totalCount === 1) {
    return { health: 'error', reason: activeAccount.error ?? '尚未登录 Codex，可在控制台发起设备码登录或导入凭据' }
  }

  const threshold = cfg.lowQuotaThreshold
  if (
    threshold > 0 &&
    ((activeQuota.fiveHours && activeQuota.fiveHours.remainingPercent <= threshold) ||
      (activeQuota.weekly && activeQuota.weekly.remainingPercent <= threshold))
  ) {
    const hasHighBackup = pool.accounts.some(
      (a) =>
        a.id !== pool.activeAccountId &&
        a.enabled &&
        !a.tosQuarantined &&
        !a.cooldownUntilMs &&
        (a.account.type === 'apiKey' ||
          ((a.quota.fiveHours?.remainingPercent ?? 100) > threshold &&
            (a.quota.weekly?.remainingPercent ?? 100) > threshold)),
    )
    return {
      health: hasHighBackup && cfg.autoFailover ? 'ready' : 'warn',
      reason: hasHighBackup && cfg.autoFailover
        ? null
        : `当前账号剩余额度已低于预警阈值 (${threshold}%)`,
    }
  }

  return { health: 'ready', reason: null }
}

export function apply(ctx: Context, entryConfig?: Record<string, unknown>): void {
  const pluginVersion = typeof __DSH_CODEX_LINK_VERSION__ === 'string' ? __DSH_CODEX_LINK_VERSION__ : '0.2.3'
  const log = (msg: string) => {
    try {
      ctx.logger.info(`[${PLUGIN_NAME}] ${msg}`)
    } catch {
      // ignore
    }
  }
  const warn = (msg: string) => {
    try {
      ctx.logger.warn(`[${PLUGIN_NAME}] ${msg}`)
    } catch {
      // ignore
    }
  }

  const resolveHome = ctx.get('dshHomePath') ?? ((...parts: string[]) => join(homedir(), '.dsh', ...parts))
  const dataDir = resolveHome(DATA_DIR_NAME)
  const mediaDir = join(dataDir, 'media')
  const auxCwd = join(dataDir, 'aux-cwd')
  try {
    mkdirSync(auxCwd, { recursive: true, mode: 0o700 })
  } catch {
    // ignore
  }

  const configStore = new ConfigStore(dataDir, entryConfig ?? {})
  const sessionStore = new SessionStore(dataDir)
  const accountPool = new AccountPool({
    dataDir,
    getConfig: () => configStore.config,
    log: warn,
  })

  // Forward declarations resolved below
  let sessionManager!: CodexSessionManager
  let quotaService!: QuotaService
  let loginManager!: AccountLoginManager

  const rpcPool = new CodexRpcPool({
    pool: accountPool,
    clientVersion: pluginVersion,
    getConfig: () => configStore.config,
    getAuxCwd: () => auxCwd,
    onNotification: (accountId, n) => {
      if (n.method === 'account/rateLimits/updated') {
        quotaService?.applyPushUpdate(accountId, n.params)
      }
      if (n.method === 'account/login/completed' || n.method === 'account/updated') {
        loginManager?.handleNotification(accountId, n)
      }
      sessionManager?.handleNotification(accountId, n)
    },
    onServerRequest: (accountId, req) => sessionManager.handleServerRequest(accountId, req),
    onExit: (accountId, { code, signal, stderrTail }) => {
      if (code !== 0) {
        sessionManager?.handleRpcExit(
          accountId,
          `Codex app-server (${accountId}) 异常退出 (code=${String(code)}, signal=${String(signal)})${stderrTail ? `: ${stderrTail.slice(-200)}` : ''}`,
        )
      }
    },
    isAccountBusy: (accountId) =>
      (sessionManager?.isAccountTurnActive(accountId) ?? false) ||
      (loginManager?.hasPendingLogin(accountId) ?? false),
    countAccountSessions: (accountId) => sessionManager?.countForAccount(accountId) ?? 0,
    log,
  })

  const pickCatalogAccountId = (): string => {
    const active = accountPool.getActive()
    if (active.enabled && active.account.authenticated) return active.id
    const anyAuth = accountPool.list().find((a) => a.enabled && a.account.authenticated)
    return anyAuth?.id ?? active.id
  }

  const catalog = new CodexModelCatalog({
    callRpc: (method, params) => rpcPool.call(pickCatalogAccountId(), method, params),
    getCodexHome: () => accountPool.resolveCodexHome(pickCatalogAccountId()),
    getConfig: () => configStore.config,
    onUpdated: () => {
      try {
        ctx.emit('llm/models-updated', PROVIDER_ID)
      } catch {
        // ignore
      }
    },
    log,
  })

  const askApproval = async (agent: Agent, params: AskApprovalParams): Promise<ApprovalOutcome> => {
    const approval = ctx.get('approval')
    if (!approval) return 'unavailable'
    return approval.request({
      agent,
      toolName: TOOL_NAME,
      reason: params.reason,
      signal: params.signal,
      ...(params.callId ? { callId: params.callId as ToolRunContext['callId'] } : {}),
    })
  }

  sessionManager = new CodexSessionManager({
    getRpc: (accountId) => rpcPool.getClient(accountId),
    getDefaultAccountId: () => accountPool.activeAccountId,
    getAccountOverrides: (accountId) => ({
      codexHome: accountPool.resolveCodexHome(accountId),
      proxyUrl: accountPool.resolveProxyUrl(accountId),
    }),
    sessionStore,
    mediaDir,
    getConfig: () => configStore.config,
    getAgent: (sid) => ctx.agents.get(sid as SessionId),
    getDefaultCwd: (sid) =>
      ctx.get('sessions')?.get(sid as SessionId)?.header.cwd ??
      ctx.get('sandboxPolicy')?.workspaceRoot ??
      process.cwd(),
    readImage: async (ref, signal) => {
      const attachments = ctx.get('attachments')
      if (!attachments) throw new Error('当前环境缺少附件服务，无法读取图片')
      return attachments.readImage(ref, signal)
    },
    askApproval,
    onContextWindow: (home, model, cw, override) => catalog.recordContextWindow(home, model, cw, override),
    onAccountSuccess: (accountId) => accountPool.recordSuccess(accountId),
    onAccountFailure: (accountId, failure) => {
      accountPool.recordFailure(accountId, failure)
      if (failure.kind === 'rate_limit') {
        void quotaService.refreshAccount(accountId, true).catch(() => {})
      }
    },
    log: warn,
  })

  quotaService = new QuotaService({
    pool: accountPool,
    callRpc: (accountId, method, params) => rpcPool.call(accountId, method, params),
    getConfig: () => configStore.config,
    isAnyTurnActive: () => sessionManager.isAnyTurnActive,
    isAccountTurnActive: (accountId) => sessionManager.isAccountTurnActive(accountId),
  })

  const ecosystemService = new EcosystemService(
    (method, params) => rpcPool.call(PRIMARY_ACCOUNT_ID, method, params),
    () => process.cwd(),
  )

  const syncSingleSandboxIfEnabled = async (accountId: string) => {
    if (!configStore.config.syncAccountCustomizations) return
    const rec = accountPool.get(accountId)
    if (!rec || rec.isPrimary || !rec.managedSandbox || !rec.codexHome) return
    try {
      await syncPrimaryEcosystemToAccount(accountPool.resolveCodexHome(PRIMARY_ACCOUNT_ID), rec.codexHome)
    } catch (err) {
      warn(`auto ecosystem sync for ${accountId} failed: ${String(err)}`)
    }
  }

  loginManager = new AccountLoginManager({
    pool: accountPool,
    rpcPool,
    onAuthenticated: async (accountId) => {
      await syncSingleSandboxIfEnabled(accountId)
      await quotaService.refreshAccount(accountId, true)
      if (catalog.allModels.length === 0) {
        await catalog.refresh().catch(() => {})
      }
    },
    log,
  })

  const adapter = new CodexLinkAdapter({
    catalog,
    sessions: sessionManager,
    pool: accountPool,
    getRpc: (accountId) => rpcPool.getClient(accountId),
    getVersion: () => rpcPool.version,
    getConfig: () => configStore.config,
    getAuxCwd: () => auxCwd,
    onRateLimitHit: (accountId) => {
      void quotaService.refreshAccount(accountId, true).catch(() => {})
    },
    log,
  })

  // Register LLM provider route (respects config.enabled toggle)
  let adapterHandle: AdapterRegistrationHandle | null = null
  const syncAdapterRegistration = () => {
    const enabled = configStore.config.enabled
    if (enabled && !adapterHandle) {
      adapterHandle = ctx.llm.registerAdapter([PROVIDER_ID], adapter)
      log(`registered provider route: ${PROVIDER_ID}`)
    } else if (!enabled && adapterHandle) {
      adapterHandle()
      adapterHandle = null
      log(`unregistered provider route: ${PROVIDER_ID}`)
    }
  }

  // Register mirror tool scoped exclusively to `codex-link`
  ctx.tools.register(
    createCodexTool({ waitForTool: (exec) => sessionManager.waitForTool(exec) }),
    { when: ({ modelSelection }) => modelSelection.provider === PROVIDER_ID },
  )

  // Observe DSH session lifecycle
  ctx.on('session/event', (session, event) => {
    sessionManager.observeSessionEvent(String(session.id), event as { type: string; data?: unknown })
  })
  ctx.on('agent/disposed', ({ agent }) => {
    sessionManager.disposeSession(String(agent.id))
  })

  const buildStatus = async (refreshIfEmpty = false): Promise<StatusPayload> => {
    if (refreshIfEmpty && quotaService.quota.fetchedAtMs === 0) {
      await Promise.allSettled([quotaService.refresh(false), catalog.ensureLoaded()])
    } else if (!catalog.allModels.length) {
      await catalog.ensureLoaded()
    }
    const cfg = configStore.config
    const poolSnap = accountPool.buildSnapshot((id) => rpcPool.getAccountRuntime(id))
    const activeRpc = rpcPool.peekClient(poolSnap.activeAccountId)
    const activeAccount = quotaService.account
    const activeQuota = quotaService.quota
    const { health, reason } = computeHealth(cfg, poolSnap, activeAccount, activeQuota, activeRpc?.lastError ?? null)

    return {
      pluginVersion,
      providerId: PROVIDER_ID,
      health,
      healthReason: reason,
      config: cfg,
      account: activeAccount,
      quota: activeQuota,
      pool: poolSnap,
      activeLogins: loginManager.listActive(),
      models: [...catalog.allModels],
      runtime: {
        transport: cfg.transportMode,
        running: activeRpc?.running ?? false,
        pid: activeRpc?.pid ?? null,
        version: rpcPool.version,
        codexBin: resolveCodexBinary(cfg),
        codexHome: accountPool.resolveCodexHome(poolSnap.activeAccountId),
        startedAtMs: activeRpc?.startedAtMs ?? null,
        activeSessions: sessionManager.activeCount,
        lastError: activeRpc?.lastError ?? null,
        processes: rpcPool.listProcesses(),
      },
      ecosystem: ecosystemService.snapshot,
    }
  }

  const handleAddAccount = async (req: AddAccountRequest) => {
    if (req.mode === 'linkDir') {
      const rec = await accountPool.linkExternalDirectory({
        codexHome: req.codexHome ?? '',
        alias: req.alias,
        proxyUrl: req.proxyUrl,
      })
      await quotaService.refreshAccount(rec.id, true)
      return { accountId: rec.id, status: await buildStatus(false) }
    }

    const rec = await accountPool.createSandboxAccount({
      alias: req.alias,
      proxyUrl: req.proxyUrl,
    })
    await syncSingleSandboxIfEnabled(rec.id)

    try {
      if (req.mode === 'device') {
        const login = await loginManager.startDeviceCodeLogin(rec.id)
        return { accountId: rec.id, login, status: await buildStatus(false) }
      }
      if (req.mode === 'oauth') {
        const login = await loginManager.startBrowserOAuthLogin(rec.id)
        return { accountId: rec.id, login, status: await buildStatus(false) }
      }
      if (req.mode === 'apiKey') {
        await loginManager.loginWithApiKey(rec.id, req.apiKey ?? '')
        return { accountId: rec.id, status: await buildStatus(false) }
      }
      if (req.mode === 'importAuthJson') {
        await loginManager.importAuthJson(rec.id, req.authJson ?? '')
        return { accountId: rec.id, status: await buildStatus(false) }
      }
      throw new Error(`未知添加模式: ${String(req.mode)}`)
    } catch (err) {
      // Roll back empty newly created sandbox on immediate validation/startup failure
      await rpcPool.disposeAccount(rec.id).catch(() => {})
      await accountPool.removeAccount(rec.id).catch(() => {})
      throw err
    }
  }

  const handleStartAccountLogin = async (req: AccountLoginRequest) => {
    if (req.mode === 'device') {
      const login = await loginManager.startDeviceCodeLogin(req.accountId)
      return { login, status: await buildStatus(false) }
    }
    if (req.mode === 'oauth') {
      const login = await loginManager.startBrowserOAuthLogin(req.accountId)
      return { login, status: await buildStatus(false) }
    }
    if (req.mode === 'apiKey') {
      await loginManager.loginWithApiKey(req.accountId, req.apiKey ?? '')
      return { status: await buildStatus(false) }
    }
    if (req.mode === 'importAuthJson') {
      await loginManager.importAuthJson(req.accountId, req.authJson ?? '')
      return { status: await buildStatus(false) }
    }
    throw new Error(`未知登录模式: ${String(req.mode)}`)
  }

  const handleSyncEcosystem = async () => {
    const sync = await syncEcosystemToPool(
      accountPool.resolveCodexHome(PRIMARY_ACCOUNT_ID),
      accountPool.list(),
    )
    ecosystemService.recordSyncResult(sync)
    return { sync, status: await buildStatus(false) }
  }

  // React to live config changes from the 4-tab console
  configStore.subscribe((_next, changedKeys) => {
    if (changedKeys.includes('enabled')) syncAdapterRegistration()
    if (changedKeys.some((k) => MODEL_LIST_KEYS.has(k))) {
      try {
        ctx.emit('llm/models-updated', PROVIDER_ID)
      } catch {
        // ignore
      }
    }
    if (changedKeys.includes('quotaPollIntervalMs')) {
      quotaService.startPolling()
    }
    if (changedKeys.some((k) => RESTART_REQUIRED_KEYS.has(k)) && !sessionManager.isAnyTurnActive) {
      void rpcPool.restart().catch((err) => warn(`restart after config change failed: ${String(err)}`))
    }
  })

  // Register HTTP API when running in Web GUI mode
  ctx.inject(['webServer', 'connection'], (child) => {
    const webServer = child.get('webServer')
    const connection = child.get('connection')
    if (!webServer || !connection) return
    child.effect(
      () =>
        registerHttpRoutes(webServer, connection, {
          getStatus: (r) => buildStatus(r),
          refreshQuota: async (accountId, all) => {
            if (accountId && !all) {
              await quotaService.refreshAccount(accountId, true)
            } else {
              await quotaService.refreshAll(true)
            }
            return buildStatus(false)
          },
          refreshModels: async () => {
            await catalog.refresh()
            return buildStatus(false)
          },
          refreshEcosystem: (cwd) => ecosystemService.refresh(cwd),
          syncEcosystem: handleSyncEcosystem,
          updateConfig: async (patch) => {
            const { config } = await configStore.update(patch)
            return { config, status: await buildStatus(false) }
          },
          restartRuntime: async (accountId) => {
            await rpcPool.restart(accountId)
            await Promise.allSettled([
              accountId ? quotaService.refreshAccount(accountId, true) : quotaService.refresh(true),
              catalog.refresh(),
            ])
            return buildStatus(false)
          },
          getSessionStats: (sid) => sessionManager.getStats(sid),
          clearSessionBinding: (sid) => {
            sessionManager.disposeSession(sid)
            sessionStore.delete(sid)
          },
          addAccount: handleAddAccount,
          startAccountLogin: handleStartAccountLogin,
          cancelAccountLogin: async (accountId, loginId) => {
            await loginManager.cancelLogin(accountId, loginId)
            return buildStatus(false)
          },
          getAccountLoginStatus: (accountId) => ({ login: loginManager.getStatus(accountId) }),
          logoutAccount: async (accountId) => {
            await loginManager.logoutAccount(accountId)
            return buildStatus(false)
          },
          setActiveAccount: async (accountId) => {
            await accountPool.setActiveAccount(accountId)
            return buildStatus(false)
          },
          updateAccount: async (accountId, patch) => {
            const { proxyChanged } = await accountPool.updateAccount(accountId, patch)
            if (proxyChanged && !sessionManager.isAccountTurnActive(accountId)) {
              await rpcPool.restart(accountId).catch(() => {})
            }
            return buildStatus(false)
          },
          reorderAccounts: async (order) => {
            await accountPool.reorder(order)
            return buildStatus(false)
          },
          removeAccount: async (accountId) => {
            await loginManager.cancelLogin(accountId).catch(() => {})
            sessionManager.disposeAccountSessions(accountId)
            sessionStore.deleteByAccount(accountId)
            await rpcPool.disposeAccount(accountId)
            await accountPool.removeAccount(accountId)
            return buildStatus(false)
          },
          clearAccountCooldown: async (accountId) => {
            await accountPool.clearCooldown(accountId)
            return buildStatus(false)
          },
        }),
      'codex-link: http routes',
    )
  })

  // Optional `/codex` slash command registration
  ctx.inject(['commands'], (child) => {
    const commands = child.get('commands')
    if (!commands || !configStore.config.slashCommandsEnabled) return
    const cmd = createCodexCommand({
      getSessionStats: (sid) => sessionManager.getStats(sid),
      getStatus: (r) => buildStatus(r),
      refreshQuota: async (accountId, all) => {
        if (accountId && !all) await quotaService.refreshAccount(accountId, true)
        else await quotaService.refreshAll(true)
        return buildStatus(false)
      },
      refreshModels: async () => {
        await catalog.refresh()
        return buildStatus(false)
      },
      refreshEcosystem: async () => {
        await ecosystemService.refresh()
        return buildStatus(false)
      },
      syncEcosystem: handleSyncEcosystem,
      updateConfig: async (patch) => {
        await configStore.update(patch)
        return buildStatus(false)
      },
      restartRuntime: async (accountId) => {
        await rpcPool.restart(accountId)
        await Promise.allSettled([
          accountId ? quotaService.refreshAccount(accountId, true) : quotaService.refresh(true),
          catalog.refresh(),
        ])
        return buildStatus(false)
      },
      clearSessionBinding: (sid) => {
        sessionManager.disposeSession(sid)
        sessionStore.delete(sid)
      },
      resolveAccountId: (ref) => accountPool.resolveAccountRef(ref)?.id,
      setActiveAccount: async (accountId) => {
        await accountPool.setActiveAccount(accountId)
        return buildStatus(false)
      },
      addSandboxAndStartDeviceLogin: async (alias) => {
        const res = await handleAddAccount({ mode: 'device', alias })
        const rec = accountPool.get(res.accountId)
        return {
          accountId: res.accountId,
          alias: rec?.alias ?? res.accountId,
          login: res.login!,
        }
      },
      startDeviceLogin: (accountId) => loginManager.startDeviceCodeLogin(accountId),
      getLoginStatus: (accountId) => loginManager.getStatus(accountId),
      cancelLogin: async (accountId) => {
        await loginManager.cancelLogin(accountId)
        return buildStatus(false)
      },
      updateAccount: async (accountId, patch) => {
        await accountPool.updateAccount(accountId, patch)
        return buildStatus(false)
      },
      removeAccount: async (accountId) => {
        await loginManager.cancelLogin(accountId).catch(() => {})
        sessionManager.disposeAccountSessions(accountId)
        sessionStore.deleteByAccount(accountId)
        await rpcPool.disposeAccount(accountId)
        await accountPool.removeAccount(accountId)
        return buildStatus(false)
      },
      clearCooldown: async (accountId) => {
        await accountPool.clearCooldown(accountId)
        return buildStatus(false)
      },
    })
    const dispose = commands.register(cmd)
    if (typeof dispose === 'function') {
      child.effect(() => dispose, 'codex-link: slash command')
    }
  })

  // Short-lived hosts (including dsh web --help) can exit during async setup.
  let disposed = false
  let loaded = false
  // Boot sequence: load persisted config, account pool & session bindings, register provider, warm catalog & quotas
  void (async () => {
    await Promise.allSettled([configStore.load(), accountPool.load(), sessionStore.load()])
    if (disposed) return
    loaded = true
    syncAdapterRegistration()
    quotaService.startPolling()
    if (configStore.config.enabled) {
      if (configStore.config.syncAccountCustomizations && accountPool.list().length > 1) {
        void handleSyncEcosystem().catch(() => {})
      }
      // Background warmup: active account + catalog first, then any secondary enabled accounts
      void (async () => {
        await Promise.allSettled([catalog.ensureLoaded(), quotaService.refresh(true)])
        if (!disposed && accountPool.list().length > 1) {
          await quotaService.refreshAll(false)
        }
      })().catch(() => {})
    }
  })()

  // Periodic media staging cleanup
  const mediaTimer = setInterval(() => {
    void sweepStaleMedia(mediaDir)
  }, 60 * 60 * 1000)
  mediaTimer.unref?.()

  // Clean disposal on plugin reload / shutdown
  ctx.effect(
    () => () => {
      disposed = true
      clearInterval(mediaTimer)
      quotaService.stopPolling()
      if (adapterHandle) {
        adapterHandle()
        adapterHandle = null
      }
      sessionManager.disposeAll()
      void loginManager.dispose()
      if (loaded) {
        void sessionStore.flush()
        void accountPool.flush()
      }
      void rpcPool.disposeAll()
    },
    'codex-link: lifecycle',
  )
}
