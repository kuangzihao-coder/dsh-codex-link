/**
 * Maps Codex app-server ThreadItems into normalized `codex_tool` records
 * and tracks lifecycle states across DSH's multi-step agent loop.
 * @module dsh-codex-link/provider/tool-mirror
 */

import type { CodexFileDiff, CodexToolPayload, CodexToolResultPayload, ToolCardKind } from '../common/types.ts'

export interface MirroredTool {
  readonly itemId: string
  readonly callId: string
  payload: CodexToolPayload
  output: string
  exitCode: number | null
  durationMs: number | null
  diffs: CodexFileDiff[]
  completed: boolean
  failed: boolean
  approvalRequested: boolean
}

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function mapPatchKind(raw: unknown): CodexFileDiff['kind'] {
  if (typeof raw === 'string') {
    if (raw === 'add' || raw === 'delete' || raw === 'update' || raw === 'move') return raw
    return 'other'
  }
  const obj = asRecord(raw)
  const t = str(obj.type)
  if (t === 'add' || t === 'delete' || t === 'update' || t === 'move') return t
  return 'other'
}

function extractFileDiffs(changes: unknown): CodexFileDiff[] {
  if (!Array.isArray(changes)) return []
  const out: CodexFileDiff[] = []
  for (const item of changes) {
    const rec = asRecord(item)
    const path = str(rec.path)
    if (!path) continue
    out.push({
      path,
      kind: mapPatchKind(rec.kind),
      diff: str(rec.diff),
    })
  }
  return out
}

function classifyCommand(command: string, commandActions: unknown): {
  kind: ToolCardKind
  title: string
  path?: string
  query?: string
} {
  const actions = Array.isArray(commandActions) ? commandActions.map(asRecord) : []
  if (actions.length > 0 && actions.every((a) => a.type === 'read')) {
    const firstPath = str(actions[0]?.path || actions[0]?.name)
    return {
      kind: 'read',
      title: actions.length === 1 && firstPath ? `读取 ${firstPath}` : `读取 ${actions.length} 个文件`,
      ...(firstPath ? { path: firstPath } : {}),
    }
  }
  if (actions.length > 0 && actions.every((a) => a.type === 'search' || a.type === 'listFiles')) {
    const first = actions[0] ?? {}
    const q = str(first.query)
    const p = str(first.path)
    const label = first.type === 'listFiles' ? `列出目录 ${p || '.'}` : `搜索 ${q || p || command}`
    return {
      kind: 'search',
      title: label,
      ...(p ? { path: p } : {}),
      ...(q ? { query: q } : {}),
    }
  }
  return {
    kind: 'terminal',
    title: command.length > 120 ? `${command.slice(0, 117)}…` : command || '执行命令',
  }
}

function formatMcpOutput(result: unknown, error: unknown): { text: string; failed: boolean } {
  if (error != null) {
    const errRec = asRecord(error)
    return { text: str(errRec.message) || JSON.stringify(error), failed: true }
  }
  if (result == null) return { text: '', failed: false }
  const resRec = asRecord(result)
  if (Array.isArray(resRec.content)) {
    const parts: string[] = []
    for (const block of resRec.content) {
      const b = asRecord(block)
      if (typeof b.text === 'string') parts.push(b.text)
      else if (b.type === 'image') parts.push('[图片结果]')
      else parts.push(JSON.stringify(b))
    }
    return { text: parts.join('\n'), failed: false }
  }
  if (resRec.structuredContent !== undefined) {
    return { text: JSON.stringify(resRec.structuredContent, null, 2), failed: false }
  }
  return { text: typeof result === 'string' ? result : JSON.stringify(result, null, 2), failed: false }
}

/**
 * Convert a Codex `ThreadItem` into a `CodexToolPayload` if it represents a tool activity.
 * Returns null for `userMessage`, `agentMessage`, `reasoning`, etc.
 */
export function parseToolItem(rawItem: unknown): {
  itemId: string
  payload: CodexToolPayload
  output: string
  exitCode: number | null
  durationMs: number | null
  diffs: CodexFileDiff[]
  completed: boolean
  failed: boolean
} | null {
  const item = asRecord(rawItem)
  const type = str(item.type)
  const itemId = str(item.id)
  if (!itemId || !type) return null

  switch (type) {
    case 'commandExecution': {
      const command = str(item.command)
      const cwd = str(item.cwd)
      const classified = classifyCommand(command, item.commandActions)
      const status = str(item.status)
      const exitCode = typeof item.exitCode === 'number' ? item.exitCode : null
      const durationMs = typeof item.durationMs === 'number' ? item.durationMs : null
      const output = str(item.aggregatedOutput)
      const completed = status === 'completed' || status === 'failed' || status === 'declined'
      const failed = status === 'failed' || status === 'declined' || (exitCode !== null && exitCode !== 0)
      return {
        itemId,
        payload: {
          callKey: itemId,
          kind: classified.kind,
          tool: classified.kind === 'read' ? 'read_file' : classified.kind === 'search' ? 'search' : 'shell',
          title: classified.title,
          command,
          ...(cwd ? { cwd } : {}),
          ...(classified.path ? { path: classified.path } : {}),
          ...(classified.query ? { query: classified.query } : {}),
        },
        output,
        exitCode,
        durationMs,
        diffs: [],
        completed,
        failed,
      }
    }
    case 'fileChange': {
      const diffs = extractFileDiffs(item.changes)
      const firstPath = diffs[0]?.path
      const title =
        diffs.length === 1 && firstPath
          ? `编辑 ${firstPath}`
          : diffs.length > 1
            ? `编辑 ${diffs.length} 个文件`
            : '修改文件'
      const status = str(item.status)
      const completed = status === 'completed' || status === 'failed' || status === 'declined'
      const failed = status === 'failed' || status === 'declined'
      const summaryLines = diffs.map((d) => `${d.kind}: ${d.path}`).join('\n')
      return {
        itemId,
        payload: {
          callKey: itemId,
          kind: 'diff',
          tool: 'apply_patch',
          title,
          ...(firstPath ? { path: firstPath } : {}),
          diffs,
        },
        output: summaryLines,
        exitCode: null,
        durationMs: null,
        diffs,
        completed,
        failed,
      }
    }
    case 'mcpToolCall': {
      const server = str(item.server)
      const tool = str(item.tool)
      const status = str(item.status)
      const completed = status === 'completed' || status === 'failed'
      const formatted = formatMcpOutput(item.result, item.error)
      return {
        itemId,
        payload: {
          callKey: itemId,
          kind: 'mcp',
          tool: tool || 'mcp_tool',
          title: server ? `${server} / ${tool}` : tool || 'MCP 工具',
          ...(server ? { server } : {}),
          input: item.arguments,
        },
        output: formatted.text,
        exitCode: null,
        durationMs: typeof item.durationMs === 'number' ? item.durationMs : null,
        diffs: [],
        completed,
        failed: status === 'failed' || formatted.failed,
      }
    }
    case 'webSearch': {
      const query = str(item.query || asRecord(item.action).query)
      return {
        itemId,
        payload: {
          callKey: itemId,
          kind: 'web',
          tool: 'web_search',
          title: query ? `网页搜索：${query}` : '网页搜索',
          ...(query ? { query } : {}),
        },
        output: str(item.output),
        exitCode: null,
        durationMs: null,
        diffs: [],
        completed: false,
        failed: false,
      }
    }
    case 'collabAgentToolCall': {
      const tool = str(item.tool) || 'subagent'
      const status = str(item.status)
      const completed = status === 'completed' || status === 'failed'
      return {
        itemId,
        payload: {
          callKey: itemId,
          kind: 'subagent',
          tool,
          title: `子代理：${tool}`,
          input: item.prompt ?? item.agentsStates,
        },
        output: str(item.result || ''),
        exitCode: null,
        durationMs: null,
        diffs: [],
        completed,
        failed: status === 'failed',
      }
    }
    case 'dynamicToolCall': {
      const tool = str(item.tool) || 'tool'
      const status = str(item.status)
      const completed = status === 'completed' || status === 'failed'
      return {
        itemId,
        payload: {
          callKey: itemId,
          kind: 'generic',
          tool,
          title: tool,
          input: item.arguments,
        },
        output: Array.isArray(item.contentItems) ? JSON.stringify(item.contentItems, null, 2) : '',
        exitCode: null,
        durationMs: null,
        diffs: [],
        completed,
        failed: status === 'failed',
      }
    }
    default:
      return null
  }
}

export class CodexToolMirror {
  private readonly items = new Map<string, MirroredTool>()
  private readonly callIdToItem = new Map<string, string>()
  private readonly published = new Set<string>()
  private readonly handedOff = new Set<string>()
  private waiters: (() => void)[] = []

  constructor(
    private readonly mintCallId: () => string,
    private readonly onReady: (itemId: string) => void,
  ) {}

  upsert(rawItem: unknown, isCompletedEvent: boolean): MirroredTool | null {
    const parsed = parseToolItem(rawItem)
    if (!parsed) return null

    const existing = this.items.get(parsed.itemId)
    const callId = existing?.callId ?? this.mintCallId()
    const mergedOutput = parsed.output || existing?.output || ''
    const mergedDiffs = parsed.diffs.length > 0 ? parsed.diffs : (existing?.diffs ?? [])
    const payload: CodexToolPayload = {
      ...parsed.payload,
      ...(mergedDiffs.length > 0 ? { diffs: mergedDiffs } : {}),
    }

    const record: MirroredTool = {
      itemId: parsed.itemId,
      callId,
      payload,
      output: mergedOutput,
      exitCode: parsed.exitCode ?? existing?.exitCode ?? null,
      durationMs: parsed.durationMs ?? existing?.durationMs ?? null,
      diffs: mergedDiffs,
      completed: isCompletedEvent || parsed.completed || (existing?.completed ?? false),
      failed: parsed.failed || (existing?.failed ?? false),
      approvalRequested: existing?.approvalRequested ?? false,
    }
    this.items.set(record.itemId, record)
    this.callIdToItem.set(callId, record.itemId)

    // FileChange cards wait for diffs or completion/approval so we never freeze an empty diff card.
    const readyToPublish =
      record.completed ||
      record.approvalRequested ||
      record.payload.kind !== 'diff' ||
      record.diffs.length > 0

    if (readyToPublish) this.publish(record.itemId)
    this.wakeAll()
    return record
  }

  appendOutputDelta(itemId: string, delta: string): void {
    const rec = this.items.get(itemId)
    if (!rec || !delta) return
    rec.output += delta
    this.wakeAll()
  }

  markApprovalRequested(itemId: string): MirroredTool | undefined {
    const rec = this.items.get(itemId)
    if (rec) {
      rec.approvalRequested = true
      this.publish(itemId)
    }
    this.wakeAll()
    return rec
  }

  notifyChange(): void {
    this.wakeAll()
  }

  handOff(itemId: string): MirroredTool | undefined {
    const rec = this.items.get(itemId)
    if (!rec || this.handedOff.has(itemId)) return undefined
    this.handedOff.add(itemId)
    return rec
  }

  getByCallId(callId: string): MirroredTool | undefined {
    const itemId = this.callIdToItem.get(callId)
    return itemId ? this.items.get(itemId) : undefined
  }

  failAllOpen(reason = 'Codex 回合在此工具完成前结束。'): void {
    let changed = false
    for (const rec of this.items.values()) {
      if (!rec.completed) {
        rec.completed = true
        rec.failed = true
        if (!rec.output) rec.output = reason
        this.publish(rec.itemId)
        changed = true
      }
    }
    if (changed) this.wakeAll()
  }

  nextChange(): Promise<void> {
    return new Promise((resolve) => {
      this.waiters.push(resolve)
    })
  }

  reset(): void {
    this.failAllOpen()
    this.items.clear()
    this.callIdToItem.clear()
    this.published.clear()
    this.handedOff.clear()
  }

  private publish(itemId: string): void {
    if (this.published.has(itemId)) return
    this.published.add(itemId)
    this.onReady(itemId)
  }

  private wakeAll(): void {
    const list = this.waiters
    this.waiters = []
    for (const fn of list) fn()
  }
}

export function buildToolResultPayload(rec: MirroredTool): CodexToolResultPayload {
  return {
    text: rec.output,
    exitCode: rec.exitCode,
    durationMs: rec.durationMs,
    ...(rec.diffs.length > 0 ? { diffs: rec.diffs } : {}),
    failed: rec.failed,
  }
}
