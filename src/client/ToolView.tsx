/**
 * Custom `tool.call.toolview` card renderer for `codex_tool`.
 * Renders Antigravity-grade Terminal, Diff, Read, Search, MCP, Web, and Generic cards.
 * @module dsh-codex-link/client/ToolView
 */

import React, { useState } from 'react'
import type { CodexFileDiff, CodexToolPayload, CodexToolResultPayload } from '../common/types.ts'
import { useCodexStatus } from './api.ts'
import { ChevronIcon, ToolKindIcon } from './icons.tsx'

interface ToolViewProps {
  readonly block?: Record<string, unknown>
  readonly cwd?: string
  readonly openFile?: (path: string) => void
  readonly callId?: string
}

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}
}

function parseRawArgs(block: Record<string, unknown>): CodexToolPayload | null {
  const call = asRecord(block.call)
  const raw = typeof call.argsRaw === 'string' ? call.argsRaw : typeof block.argsRaw === 'string' ? block.argsRaw : ''
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return null
    return parsed as CodexToolPayload
  } catch {
    return null
  }
}

function extractResultText(block: Record<string, unknown>): string {
  const content = block.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        const rec = asRecord(item)
        return typeof rec.text === 'string' ? rec.text : ''
      })
      .filter(Boolean)
      .join('\n')
  }
  const err = asRecord(block.error)
  if (typeof err.message === 'string') return err.message
  return ''
}

function parseResult(block: Record<string, unknown>): CodexToolResultPayload {
  const rawText = extractResultText(block)
  if (rawText.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(rawText)
      if (typeof parsed === 'object' && parsed !== null && 'text' in parsed) {
        const r = parsed as Record<string, unknown>
        return {
          text: typeof r.text === 'string' ? r.text : '',
          exitCode: typeof r.exitCode === 'number' ? r.exitCode : null,
          durationMs: typeof r.durationMs === 'number' ? r.durationMs : null,
          diffs: Array.isArray(r.diffs) ? (r.diffs as CodexFileDiff[]) : undefined,
          failed: r.failed === true,
        }
      }
    } catch {
      // fall through to plain text
    }
  }
  return { text: rawText, exitCode: null, durationMs: null, failed: false }
}

function computeDiffStats(diffs: readonly CodexFileDiff[]): { add: number; del: number } {
  let add = 0
  let del = 0
  for (const d of diffs) {
    for (const line of d.diff.split(/\r?\n/)) {
      if (line.startsWith('+++') || line.startsWith('---')) continue
      if (line.startsWith('+')) add++
      else if (line.startsWith('-')) del++
    }
  }
  return { add, del }
}

function shortenPath(fullPath: string, cwd?: string): string {
  if (cwd && fullPath.startsWith(cwd)) {
    const rel = fullPath.slice(cwd.length).replace(/^[/\\]+/, '')
    return rel || fullPath
  }
  return fullPath
}

function formatDuration(ms: number | null | undefined): string | null {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return null
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

export function CodexToolView(props: ToolViewProps): React.ReactElement | null {
  const { status } = useCodexStatus()
  const [open, setOpen] = useState(false)

  // Allow user to opt out back to DSH default tool presentation
  if (status && !status.config.enableToolView) return null

  const block = asRecord(props?.block)
  const args = parseRawArgs(block)
  if (!args) return null

  const settled = block.kind === 'tool-result' || 'content' in block
  const isErr = block.isError === true || (block.error !== undefined && block.error !== null)
  const result = parseResult(block)
  const diffs = result.diffs && result.diffs.length > 0 ? result.diffs : (args.diffs ?? [])
  const diffStats = diffs.length > 0 ? computeDiffStats(diffs) : null
  const dur = formatDuration(result.durationMs)
  const failed = isErr || result.failed === true

  const headerTitle =
    args.kind === 'terminal' && args.command
      ? args.command
      : args.kind === 'read' && args.path
        ? `读取 ${shortenPath(args.path, props.cwd)}`
        : args.kind === 'diff' && diffs.length === 1 && diffs[0]
          ? `编辑 ${shortenPath(diffs[0].path, props.cwd)}`
          : args.title || args.tool

  const statusBadge = !settled ? (
    <span className="cl-pill cl-pill-blue">运行中…</span>
  ) : failed ? (
    <span className="cl-pill cl-pill-red">
      {result.exitCode != null ? `退出 ${result.exitCode}` : '失败'}
    </span>
  ) : (
    <span className="cl-pill cl-pill-green">完成</span>
  )

  return (
    <div className="cl-tv-card">
      <button
        type="button"
        className="cl-tv-header"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <ChevronIcon size={13} open={open} />
        <span className="cl-tv-kind-icon">
          <ToolKindIcon kind={args.kind} size={13} />
        </span>
        <span className={`cl-tv-title${args.kind === 'terminal' ? ' cl-tv-mono' : ''}`} title={headerTitle}>
          {headerTitle}
        </span>
        <span className="cl-tv-meta">
          {diffStats && (diffStats.add > 0 || diffStats.del > 0) ? (
            <>
              <span className="cl-tv-add">+{diffStats.add}</span>
              <span className="cl-tv-del">-{diffStats.del}</span>
            </>
          ) : null}
          {args.server ? <span className="cl-pill cl-pill-violet">{args.server}</span> : null}
          {dur ? <span>{dur}</span> : null}
          {statusBadge}
        </span>
      </button>

      {open ? (
        <div className="cl-tv-body">
          {args.kind === 'terminal' && args.command ? (
            <pre className="cl-tv-pre">
              {`$ ${args.command}${args.cwd ? `\n# cwd: ${args.cwd}` : ''}`}
            </pre>
          ) : null}

          {diffs.length > 0
            ? diffs.map((d, idx) => (
                <div key={`${d.path}-${idx}`} className="cl-diff-file">
                  <div className="cl-diff-head">
                    {props.openFile ? (
                      <button
                        type="button"
                        className="cl-diff-link"
                        onClick={() => props.openFile?.(d.path)}
                      >
                        {shortenPath(d.path, props.cwd)}
                      </button>
                    ) : (
                      <span>{shortenPath(d.path, props.cwd)}</span>
                    )}
                    <span className="cl-pill cl-pill-neutral">{d.kind}</span>
                  </div>
                  {d.diff ? (
                    <div className="cl-diff-lines">
                      {d.diff.split(/\r?\n/).map((line, li) => {
                        const cls =
                          line.startsWith('@@')
                            ? 'cl-diff-line cl-diff-hunk'
                            : line.startsWith('+') && !line.startsWith('+++')
                              ? 'cl-diff-line cl-diff-plus'
                              : line.startsWith('-') && !line.startsWith('---')
                                ? 'cl-diff-line cl-diff-minus'
                                : 'cl-diff-line'
                        return (
                          <div key={li} className={cls}>
                            {line || ' '}
                          </div>
                        )
                      })}
                    </div>
                  ) : null}
                </div>
              ))
            : null}

          {args.input !== undefined && args.kind !== 'terminal' && args.kind !== 'diff' ? (
            <pre className="cl-tv-pre">
              {typeof args.input === 'string' ? args.input : JSON.stringify(args.input, null, 2)}
            </pre>
          ) : null}

          {result.text ? (
            <pre className="cl-tv-pre">{result.text}</pre>
          ) : settled && diffs.length === 0 ? (
            <div className="cl-row-desc">（无输出）</div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
