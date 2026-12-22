/**
 * Persistent stdio JSON-RPC client for `codex app-server`.
 * Handles handshake, request multiplexing, server notifications, server approval
 * requests, crash recovery, and clean disposal.
 * @module dsh-codex-link/runtime/codex-rpc
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { Interface as ReadlineInterface } from 'node:readline'
import { DEFAULT_RPC_TIMEOUT_MS, DEFAULT_START_TIMEOUT_MS, PLUGIN_NAME } from '../common/constants.ts'

export interface RpcNotification {
  readonly method: string
  readonly params?: unknown
}

export interface RpcServerRequest {
  readonly id: string | number
  readonly method: string
  readonly params?: unknown
}

export interface RpcErrorObject {
  readonly code: number
  readonly message: string
  readonly data?: unknown
}

export class CodexRpcError extends Error {
  readonly rpcCode: number
  readonly rpcData?: unknown

  constructor(message: string, rpcCode = -32000, rpcData?: unknown) {
    super(message)
    this.name = 'CodexRpcError'
    this.rpcCode = rpcCode
    this.rpcData = rpcData
  }
}

export interface CodexRpcOptions {
  readonly resolveSpawn: () => { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }
  readonly clientVersion: string
  readonly startTimeoutMs?: number
  readonly requestTimeoutMs?: number
  readonly onNotification?: (notification: RpcNotification) => void
  readonly onServerRequest?: (request: RpcServerRequest) => Promise<unknown>
  readonly onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string }) => void
  readonly log?: (message: string) => void
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout | undefined
}

const MAX_STDERR_BYTES = 4096

export function extractCodexVersion(userAgent: unknown): string | null {
  if (typeof userAgent !== 'string') return null
  const m = userAgent.match(/\/([0-9]+\.[0-9]+\.[0-9A-Za-z.-]+)/)
  return m?.[1] ?? null
}

export class CodexRpcClient {
  private child: ChildProcess | null = null
  private rl: ReadlineInterface | null = null
  private startPromise: Promise<void> | null = null
  private nextId = 1
  private readonly pending = new Map<number, PendingCall>()
  private readonly listeners = new Set<(notification: RpcNotification) => void>()
  private stderrTail = ''
  private disposed = false

  private _version: string | null = null
  private _codexHome: string | null = null
  private _startedAtMs: number | null = null
  private _lastError: string | null = null
  private _lastCommand = 'codex'

  constructor(private readonly options: CodexRpcOptions) {}

  get running(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed
  }

  get pid(): number | null {
    return this.running ? (this.child?.pid ?? null) : null
  }

  get version(): string | null {
    return this._version
  }

  get codexHome(): string | null {
    return this._codexHome
  }

  get startedAtMs(): number | null {
    return this._startedAtMs
  }

  get lastError(): string | null {
    return this._lastError
  }

  get command(): string {
    return this._lastCommand
  }

  subscribe(listener: (notification: RpcNotification) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async ensureStarted(signal?: AbortSignal): Promise<void> {
    if (this.disposed) throw new CodexRpcError('Codex RPC client has been disposed')
    if (this.running && this.startPromise === null) return
    if (this.startPromise !== null) {
      await this.awaitWithAbort(this.startPromise, signal)
      return
    }
    const p = this.startInternal()
    this.startPromise = p
    try {
      await this.awaitWithAbort(p, signal)
    } finally {
      if (this.startPromise === p) this.startPromise = null
    }
  }

  async call<T = unknown>(
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    await this.ensureStarted(opts?.signal)
    return this.rawCall<T>(method, params, opts)
  }

  notify(method: string, params?: unknown): void {
    if (!this.running || !this.child?.stdin?.writable) return
    const payload: Record<string, unknown> = { method }
    if (params !== undefined) payload.params = params
    this.child.stdin.write(JSON.stringify(payload) + '\n')
  }

  async restart(): Promise<void> {
    await this.stopChild()
    this._lastError = null
    if (!this.disposed) {
      await this.ensureStarted()
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await this.stopChild()
    this.listeners.clear()
  }

  private async startInternal(): Promise<void> {
    const spec = this.options.resolveSpawn()
    this._lastCommand = spec.command
    this.stderrTail = ''
    this._lastError = null

    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    if (!child.stdin || !child.stdout) {
      child.kill()
      throw new CodexRpcError('Failed to open stdio pipes for codex app-server')
    }

    this.child = child
    this._startedAtMs = Date.now()

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-MAX_STDERR_BYTES)
    })

    const rl = createInterface({ input: child.stdout })
    this.rl = rl
    rl.on('line', (line) => {
      this.handleLine(line)
    })

    const spawnError = new Promise<never>((_resolve, reject) => {
      child.once('error', (err) => {
        const msg = `无法启动 Codex (${spec.command}): ${err.message}`
        this._lastError = msg
        reject(new CodexRpcError(msg))
      })
    })

    child.once('exit', (code, signal) => {
      if (this.child === child) {
        this.child = null
        this._startedAtMs = null
      }
      rl.close()
      if (this.rl === rl) this.rl = null
      const tail = this.stderrTail.trim()
      const msg =
        code === 0 || this.disposed
          ? 'Codex app-server 已停止'
          : `Codex app-server 异常退出 (code=${String(code)}, signal=${String(signal)})${tail ? `: ${tail.slice(-300)}` : ''}`
      if (code !== 0 && !this.disposed) {
        this._lastError = msg
      }
      this.rejectAllPending(new CodexRpcError(msg))
      this.options.onExit?.({ code, signal, stderrTail: tail })
    })

    const timeoutMs = this.options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS
    try {
      const initResult = await Promise.race([
        this.rawCall<{ userAgent?: string; codexHome?: string }>(
          'initialize',
          {
            clientInfo: { name: PLUGIN_NAME, version: this.options.clientVersion },
            capabilities: { experimentalApi: true },
          },
          { timeoutMs },
        ),
        spawnError,
      ])
      this._version = extractCodexVersion(initResult?.userAgent)
      this._codexHome = typeof initResult?.codexHome === 'string' ? initResult.codexHome : null
      this.notify('initialized')
      this._lastError = null
      this.options.log?.(
        `codex app-server ready (pid=${String(child.pid)}, version=${this._version ?? 'unknown'}, home=${this._codexHome ?? 'default'})`,
      )
    } catch (err) {
      this._lastError = err instanceof Error ? err.message : String(err)
      await this.stopChild()
      throw err
    }
  }

  private rawCall<T>(
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    if (!this.child?.stdin?.writable) {
      return Promise.reject(new CodexRpcError('Codex app-server 未运行'))
    }
    const signal = opts?.signal
    if (signal?.aborted) {
      return Promise.reject(new CodexRpcError('请求已取消'))
    }

    const id = this.nextId++
    const timeoutMs = opts?.timeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS

    return new Promise<T>((resolve, reject) => {
      const cleanup = () => {
        const entry = this.pending.get(id)
        if (entry?.timer) clearTimeout(entry.timer)
        this.pending.delete(id)
        signal?.removeEventListener('abort', onAbort)
      }

      const onAbort = () => {
        cleanup()
        reject(new CodexRpcError(`Codex RPC ${method} 已取消`))
      }

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              cleanup()
              reject(new CodexRpcError(`Codex RPC ${method} 超时 (${Math.ceil(timeoutMs / 1000)}s)`))
            }, timeoutMs)
          : undefined
      timer?.unref?.()

      signal?.addEventListener('abort', onAbort, { once: true })

      this.pending.set(id, {
        resolve: (val) => {
          cleanup()
          resolve(val as T)
        },
        reject: (err) => {
          cleanup()
          reject(err)
        },
        timer,
      })

      const message: Record<string, unknown> = { id, method }
      if (params !== undefined) message.params = params
      try {
        this.child?.stdin?.write(JSON.stringify(message) + '\n')
      } catch (err) {
        cleanup()
        reject(new CodexRpcError(`写入 Codex stdin 失败: ${err instanceof Error ? err.message : String(err)}`))
      }
    })
  }

  private handleLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed !== 'object' || parsed === null) return
      msg = parsed as Record<string, unknown>
    } catch {
      return
    }

    const hasId = 'id' in msg && (typeof msg.id === 'number' || typeof msg.id === 'string')
    const hasMethod = typeof msg.method === 'string'

    if (hasId && !hasMethod) {
      // Response to our client request
      const numericId = typeof msg.id === 'number' ? msg.id : Number(msg.id)
      const entry = this.pending.get(numericId)
      if (!entry) return
      if (msg.error !== undefined && msg.error !== null) {
        const errObj = msg.error as Partial<RpcErrorObject>
        entry.reject(
          new CodexRpcError(
            typeof errObj.message === 'string' ? errObj.message : 'Codex RPC error',
            typeof errObj.code === 'number' ? errObj.code : -32000,
            errObj.data,
          ),
        )
      } else {
        entry.resolve(msg.result)
      }
      return
    }

    if (hasMethod && hasId) {
      // Server-initiated request (e.g. approval request)
      const req: RpcServerRequest = {
        id: msg.id as string | number,
        method: msg.method as string,
        params: msg.params,
      }
      void this.dispatchServerRequest(req)
      return
    }

    if (hasMethod) {
      // Server notification
      const notification: RpcNotification = {
        method: msg.method as string,
        params: msg.params,
      }
      this.options.onNotification?.(notification)
      for (const listener of this.listeners) {
        try {
          listener(notification)
        } catch (err) {
          this.options.log?.(`notification listener error: ${String(err)}`)
        }
      }
    }
  }

  private async dispatchServerRequest(req: RpcServerRequest): Promise<void> {
    try {
      if (!this.options.onServerRequest) {
        this.writeReply({ id: req.id, error: { code: -32601, message: `Unhandled server request: ${req.method}` } })
        return
      }
      const result = await this.options.onServerRequest(req)
      this.writeReply({ id: req.id, result })
    } catch (err) {
      this.writeReply({
        id: req.id,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      })
    }
  }

  private writeReply(payload: Record<string, unknown>): void {
    if (!this.running || !this.child?.stdin?.writable) return
    try {
      this.child.stdin.write(JSON.stringify(payload) + '\n')
    } catch {
      // Child already closed
    }
  }

  private rejectAllPending(err: Error): void {
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.reject(err)
    }
    this.pending.clear()
  }

  private async stopChild(): Promise<void> {
    const child = this.child
    this.child = null
    this._startedAtMs = null
    if (this.rl) {
      this.rl.close()
      this.rl = null
    }
    if (!child) return
    try {
      child.stdin?.end()
    } catch {
      // ignore
    }
    if (child.exitCode !== null) return

    await new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        resolve()
      }
      child.once('exit', done)
      try {
        child.kill('SIGTERM')
      } catch {
        done()
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
        done()
      }, 2500)
      killTimer.unref?.()
    })
  }

  private awaitWithAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
    if (!signal) return promise
    if (signal.aborted) return Promise.reject(new CodexRpcError('请求已取消'))
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(new CodexRpcError('请求已取消'))
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        () => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        },
        (err) => {
          signal.removeEventListener('abort', onAbort)
          reject(err)
        },
      )
    })
  }
}
