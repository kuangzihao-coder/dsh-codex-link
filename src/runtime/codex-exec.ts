/**
 * Single-turn fallback runner via `codex exec --json` (optional transport mode).
 * @module dsh-codex-link/runtime/codex-exec
 */

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { SandboxMode } from '../common/types.ts'

export interface CodexExecRequest {
  readonly command: string
  readonly env: NodeJS.ProcessEnv
  readonly cwd: string
  readonly prompt: string
  readonly model?: string
  readonly contextWindow?: number
  readonly effort?: string
  readonly sandboxMode: SandboxMode
  readonly bypassApproval: boolean
  readonly resumeThreadId?: string
  readonly images?: readonly string[]
  readonly addDirs?: readonly string[]
  readonly ephemeral?: boolean
  readonly signal?: AbortSignal
}

export interface CodexExecEvent {
  readonly type: string
  readonly [key: string]: unknown
}

export async function* runCodexExec(req: CodexExecRequest): AsyncGenerator<CodexExecEvent> {
  const args: string[] = ['exec']
  args.push('--json', '--skip-git-repo-check', '-C', req.cwd)
  if (req.ephemeral) args.push('--ephemeral')
  if (req.model) args.push('-m', req.model)
  if (req.contextWindow) args.push('-c', `model_context_window=${req.contextWindow}`)
  if (req.effort && req.effort !== 'auto') args.push('-c', `model_reasoning_effort="${req.effort}"`)
  if (req.bypassApproval) {
    args.push('--dangerously-bypass-approvals-and-sandbox')
  } else {
    args.push('-s', req.sandboxMode)
  }
  for (const dir of req.addDirs ?? []) {
    args.push('--add-dir', dir)
  }
  // exec-only flags such as -C and -s must precede the resume subcommand.
  if (req.resumeThreadId && !req.ephemeral) {
    args.push('resume', req.resumeThreadId)
  }
  for (const img of req.images ?? []) {
    args.push('-i', img)
  }
  args.push('-')

  const child = spawn(req.command, args, {
    cwd: req.cwd,
    env: req.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })

  let stderr = ''
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4096)
  })

  const onAbort = () => {
    try {
      child.kill('SIGTERM')
    } catch {
      // ignore
    }
  }
  req.signal?.addEventListener('abort', onAbort, { once: true })

  child.stdin?.write(req.prompt)
  child.stdin?.end()

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, sig) => resolve({ code, signal: sig }))
  })

  try {
    if (child.stdout) {
      const rl = createInterface({ input: child.stdout })
      for await (const line of rl) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const parsed: unknown = JSON.parse(trimmed)
          if (typeof parsed === 'object' && parsed !== null && typeof (parsed as { type?: unknown }).type === 'string') {
            yield parsed as CodexExecEvent
          }
        } catch {
          // ignore non-json lines
        }
      }
    }
    const { code } = await exitPromise
    if (req.signal?.aborted) {
      throw new Error('Codex 执行已中止')
    }
    if (code !== 0) {
      throw new Error(`codex exec 退出异常 (code=${String(code)})${stderr.trim() ? `: ${stderr.trim().slice(-300)}` : ''}`)
    }
  } finally {
    req.signal?.removeEventListener('abort', onAbort)
  }
}
