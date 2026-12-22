/**
 * DSH `LlmAdapter` implementation for `codex-link`.
 * Integrates natively into DSH's `/model` picker with real context windows,
 * selectable reasoning efforts, streaming, multi-account quota-aware routing,
 * transparent pre-output failover with TOS circuit breaker, and ephemeral auxiliary calls.
 * @module dsh-codex-link/provider/adapter
 */

import { LlmAdapter, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  ResolvedRetryPolicy,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { PROVIDER_ID } from '../common/constants.ts'
import type { RuntimeConfig } from '../common/types.ts'
import { classifyCodexError } from '../domain/account-pool.ts'
import type { AccountPool } from '../domain/account-pool.ts'
import { extractMessageText } from '../domain/handoff.ts'
import { getWindowOverride, type CodexModelCatalog } from '../domain/model-catalog.ts'
import { parseThreadTokenUsage, toDshTokenUsage } from '../domain/usage.ts'
import type { CodexRpcClient, RpcNotification } from '../runtime/codex-rpc.ts'
import { CodexAccountFailureError } from './codex-session.ts'
import type { CodexSessionManager } from './session-manager.ts'

const NO_RETRY: ResolvedRetryPolicy = resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'dsh-codex-link')
const MAX_FAILOVER_ATTEMPTS = 5

export interface CodexAdapterDeps {
  readonly catalog: CodexModelCatalog
  readonly sessions: CodexSessionManager
  readonly pool: AccountPool
  readonly getRpc: (accountId: string) => CodexRpcClient
  readonly getVersion: () => string | null
  readonly getConfig: () => RuntimeConfig
  readonly getAuxCwd: () => string
  readonly onRateLimitHit?: (accountId: string) => void
  readonly log?: (msg: string) => void
}

export class CodexLinkAdapter extends LlmAdapter {
  constructor(private readonly deps: CodexAdapterDeps) {
    super()
  }

  override providerInfo(_provider: string): LlmProviderInfo {
    const ver = this.deps.getVersion()
    return {
      id: PROVIDER_ID,
      name: ver ? `Codex (codex CLI · ${ver})` : 'Codex (codex CLI)',
    }
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    return NO_RETRY
  }

  override listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    return this.deps.catalog.listDshModels()
  }

  override resolveModel(_provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return this.deps.catalog.resolveDshModel(model)
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    if (signal?.aborted) {
      throw new LlmError('请求已取消', 'ABORTED')
    }
    const resolved = await this.resolveModel(provider, model)
    return {
      model: resolved,
      stream: (options) => this.stream({ ...options, signal: options.signal ?? signal }),
    }
  }

  override async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    const { model, reasoningEffort, sessionId, messages, signal, purpose } = options
    signal?.throwIfAborted()

    // Auxiliary requests (session-title, compaction, auto-review, etc.) run on an isolated
    // ephemeral read-only Codex thread so they never pollute user conversations or files.
    if (purpose !== undefined || sessionId === undefined) {
      yield* this.streamEphemeralAuxiliary(options)
      return
    }

    const sid = String(sessionId)
    const existingSession = this.deps.sessions.resolve(sid)

    // Mid-turn continuation (e.g. step 2 after `codex_tool` finishes): stay on the exact same account & thread.
    if (existingSession.isTurnActive || existingSession.hasPendingQueue) {
      yield* existingSession.stream({
        messages,
        model,
        ...(reasoningEffort ? { reasoningEffort: String(reasoningEffort) } : {}),
        currentTurnMessageIds: this.deps.sessions.currentTurnMessageIds(sid),
        signal,
      })
      return
    }

    // New turn: pick account according to pool policy, sticky session affinity, and auto-failover
    const cfg = this.deps.getConfig()
    const preferredAccountId = this.deps.sessions.getPreferredAccountId(sid)
    const attempted = new Set<string>()
    const maxAttempts = cfg.autoFailover ? Math.min(MAX_FAILOVER_ATTEMPTS, Math.max(1, this.deps.pool.list().length)) : 1

    let lastError: Error | null = null

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      signal?.throwIfAborted()
      const candidate =
        this.deps.pool.selectNextAccount({
          preferredAccountId: attempt === 0 ? preferredAccountId : null,
          excludeIds: attempted,
        }) ?? (attempt === 0 ? this.fallbackActiveCandidate(attempted) : null)

      if (!candidate) {
        if (lastError) {
          throw new LlmError(`号池中已无更多可用 Codex 账号：${lastError.message}`, 'POOL_EXHAUSTED')
        }
        throw new LlmError('当前没有可用的 Codex 账号（已停用、冷却或风控隔离），请在 Codex 控制台检查账号状态。', 'NO_AVAILABLE_ACCOUNT')
      }

      attempted.add(candidate.id)
      const session = this.deps.sessions.resolve(sid, candidate.id)
      session.bindAccount(candidate.id)

      try {
        yield* session.stream({
          messages,
          model,
          ...(reasoningEffort ? { reasoningEffort: String(reasoningEffort) } : {}),
          currentTurnMessageIds: this.deps.sessions.currentTurnMessageIds(sid),
          signal,
        })
        return
      } catch (err) {
        if (signal?.aborted) throw err
        if (err instanceof CodexAccountFailureError && err.preOutput) {
          const failure = err.failure
          this.deps.pool.recordFailure(candidate.id, failure)
          lastError = err

          if (failure.kind === 'rate_limit') {
            this.deps.onRateLimitHit?.(candidate.id)
          }

          // Safety circuit breaker: never failover on TOS / account ban!
          if (failure.kind === 'tos') {
            throw new LlmError(
              `账号「${candidate.alias}」触发风控/封禁熔断，已自动隔离并停止切换其他账号：${failure.message}`,
              'TOS_QUARANTINE',
            )
          }

          if (!cfg.autoFailover || !failure.failoverAllowed) {
            throw new LlmError(failure.message, failure.kind.toUpperCase())
          }

          const next = this.deps.pool.selectNextAccount({ excludeIds: attempted })
          if (next) {
            this.deps.pool.recordFailover(candidate.id, next.id, failure.message)
            this.deps.log?.(`auto-failover: ${candidate.alias} (${candidate.id}) -> ${next.alias} (${next.id}) [${failure.kind}]`)
            continue
          }

          throw new LlmError(
            `账号「${candidate.alias}」触发 ${failure.kind === 'rate_limit' ? '限流' : '登录失效'}，且号池暂无其他可用账号：${failure.message}`,
            failure.kind.toUpperCase(),
          )
        }
        throw err
      }
    }

    throw lastError ?? new LlmError('Codex 请求失败', 'CODEX_TURN_FAILED')
  }

  private fallbackActiveCandidate(exclude: ReadonlySet<string>) {
    const active = this.deps.pool.getActive()
    if (!active || exclude.has(active.id)) return null
    if (active.tosQuarantined || !active.enabled) return null
    return active
  }

  private async *streamEphemeralAuxiliary(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    const cfg = this.deps.getConfig()
    if (!cfg.allowAuxiliary) {
      throw new LlmError(`已在 Codex 设置中关闭辅助模型请求（${String(options.purpose ?? 'one-shot')}）。`, 'UNSUPPORTED_OPTION')
    }

    const promptParts: string[] = []
    if (options.system?.trim()) {
      promptParts.push(options.system.trim())
    }
    for (const msg of options.messages) {
      const text = extractMessageText(msg)
      if (!text) continue
      if (msg.role === 'system') promptParts.push(text)
      else if (msg.role === 'user') promptParts.push(text)
      else if (msg.role === 'assistant') promptParts.push(`Assistant:\n${text}`)
    }
    const prompt = promptParts.join('\n\n').trim() || '请按要求回复。'
    const auxModel = cfg.auxiliaryModel || options.model || this.deps.catalog.defaultModelId
    const auxCwd = this.deps.getAuxCwd()

    const attempted = new Set<string>()
    const maxAttempts = cfg.autoFailover ? Math.min(3, Math.max(1, this.deps.pool.list().length)) : 1

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      options.signal?.throwIfAborted()
      const candidate =
        this.deps.pool.selectNextAccount({ excludeIds: attempted }) ??
        (attempt === 0 ? this.fallbackActiveCandidate(attempted) : null)
      if (!candidate) {
        throw new LlmError('当前无可用 Codex 账号执行辅助请求', 'NO_AVAILABLE_ACCOUNT')
      }
      attempted.add(candidate.id)
      const rpc = this.deps.getRpc(candidate.id)

      let startedText = false
      try {
        const override = await getWindowOverride(
          this.deps.pool.resolveCodexHome(candidate.id), auxModel, cfg.contextWindowMode,
        )
        const started = await rpc.call<{ thread?: { id?: string } }>(
          'thread/start',
          {
            ...(override ? { config: { model_context_window: override } } : {}),
            cwd: auxCwd,
            model: auxModel,
            approvalPolicy: 'never',
            sandbox: 'read-only',
            ephemeral: true,
          },
          { signal: options.signal },
        )
        const threadId = started?.thread?.id
        if (!threadId) {
          throw new LlmError('Codex 无法创建临时辅助会话', 'CODEX_AUX_FAILED')
        }

        const chunks: string[] = []
        let done = false
        let errorMsg: string | null = null
        let usageChunk: ReturnType<typeof toDshTokenUsage> = null
        let wake: (() => void) | null = null
        let streamedViaDelta = false

        const notifyWake = () => {
          if (wake) {
            const w = wake
            wake = null
            w()
          }
        }

        const unsubscribe = rpc.subscribe((n: RpcNotification) => {
          const p = (typeof n.params === 'object' && n.params !== null ? n.params : {}) as Record<string, unknown>
          if (p.threadId !== threadId) return
          if (n.method === 'item/agentMessage/delta' && typeof p.delta === 'string' && p.delta) {
            streamedViaDelta = true
            chunks.push(p.delta)
            notifyWake()
          } else if (n.method === 'item/completed') {
            const item = (typeof p.item === 'object' && p.item !== null ? p.item : {}) as Record<string, unknown>
            if (item.type === 'agentMessage' && typeof item.text === 'string' && item.text && !streamedViaDelta) {
              chunks.push(item.text)
              notifyWake()
            }
          } else if (n.method === 'thread/tokenUsage/updated') {
            const parsed = parseThreadTokenUsage(p)
            if (parsed) usageChunk = parsed.last && toDshTokenUsage(parsed.last)
          } else if (n.method === 'turn/completed') {
            const turn = (typeof p.turn === 'object' && p.turn !== null ? p.turn : {}) as Record<string, unknown>
            if (turn.status === 'failed') {
              const err = (typeof turn.error === 'object' && turn.error !== null ? turn.error : {}) as Record<string, unknown>
              errorMsg = typeof err.message === 'string' ? err.message : 'Codex 辅助请求失败'
            }
            done = true
            notifyWake()
          }
        })

        let turnId: string | undefined
        try {
          const turnRes = await rpc.call<{ turn?: { id?: string } }>(
            'turn/start',
            {
              threadId,
              input: [{ type: 'text', text: prompt, text_elements: [] }],
              cwd: auxCwd,
              model: auxModel,
              effort: 'low',
              approvalPolicy: 'never',
              sandboxPolicy: { type: 'readOnly', networkAccess: false },
            },
            { signal: options.signal },
          )
          turnId = turnRes?.turn?.id

          let acc = ''
          while (!done || chunks.length > 0) {
            if (options.signal?.aborted) {
              if (turnId) void rpc.call('turn/interrupt', { threadId, turnId }).catch(() => {})
              if (startedText) yield { type: 'block-end', index: 0, block: { type: 'text', text: acc } }
              yield { type: 'finish', reason: { kind: 'aborted', failure: { message: '已中止', code: 'ABORTED' } } }
              return
            }
            if (chunks.length > 0) {
              const part = chunks.shift()!
              if (!startedText) {
                startedText = true
                yield { type: 'block-start', index: 0, blockType: 'text' }
              }
              acc += part
              yield { type: 'text-delta', index: 0, text: part }
              continue
            }
            await new Promise<void>((resolve) => {
              wake = resolve
              options.signal?.addEventListener('abort', () => resolve(), { once: true })
            })
          }

          if (errorMsg && !startedText) {
            throw new CodexAccountFailureError(candidate.id, classifyCodexError(errorMsg), true)
          }

          if (startedText) {
            yield { type: 'block-end', index: 0, block: { type: 'text', text: acc } }
          }
          if (usageChunk) {
            yield { type: 'usage', usage: usageChunk }
          }
          if (errorMsg) {
            this.deps.pool.recordFailure(candidate.id, classifyCodexError(errorMsg))
            yield { type: 'finish', reason: { kind: 'error', failure: { message: errorMsg, code: 'CODEX_AUX_FAILED' } } }
          } else {
            this.deps.pool.recordSuccess(candidate.id)
            yield { type: 'finish', reason: { kind: 'stop' } }
          }
          return
        } finally {
          unsubscribe()
        }
      } catch (err) {
        if (options.signal?.aborted || startedText) throw err
        const classified = err instanceof CodexAccountFailureError ? err.failure : classifyCodexError(err)
        this.deps.pool.recordFailure(candidate.id, classified)
        if (classified.kind === 'rate_limit') {
          this.deps.onRateLimitHit?.(candidate.id)
        }
        if (classified.kind === 'tos' || !cfg.autoFailover || !classified.failoverAllowed) {
          throw new LlmError(classified.message, classified.kind.toUpperCase())
        }
        const next = this.deps.pool.selectNextAccount({ excludeIds: attempted })
        if (!next) throw new LlmError(classified.message, classified.kind.toUpperCase())
        this.deps.pool.recordFailover(candidate.id, next.id, classified.message)
      }
    }
  }
}
