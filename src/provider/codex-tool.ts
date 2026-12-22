/**
 * Mirror tool `codex_tool` registered exclusively for `codex-link` sessions.
 * Executes nothing itself — waits for Codex CLI's real tool execution to finish,
 * bridges approval requests to DSH, and supplies clean presentation metadata.
 * @module dsh-codex-link/provider/codex-tool
 */

import { HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool, TOOL_ABORTED } from '@deepseek-ai/dsh-tools'
import type {
  ToolCallKind,
  ToolCallView,
  ToolDefinition,
  ToolResult,
  ToolResultView,
  ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import { TOOL_NAME } from '../common/constants.ts'
import type { CodexFileDiff, CodexToolPayload, CodexToolResultPayload } from '../common/types.ts'

export interface CodexToolDeps {
  waitForTool(exec: ToolRunContext): Promise<CodexToolResultPayload>
}

const DIFF_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    kind: { type: 'string', required: true },
    diff: { type: 'string', required: true },
  },
} as const

function mapToDshKind(kind: CodexToolPayload['kind']): ToolCallKind {
  switch (kind) {
    case 'terminal':
      return 'execute'
    case 'diff':
      return 'edit'
    case 'read':
      return 'read'
    case 'search':
      return 'search'
    case 'web':
      return 'fetch'
    default:
      return 'other'
  }
}

function presentCall(args: CodexToolPayload): ToolCallView {
  if (args.kind === 'terminal' && args.command) {
    return {
      card: 'terminal',
      title: args.command,
      ...(args.title && args.title !== args.command ? { description: args.title } : {}),
    }
  }
  return {
    card: 'generic',
    title: args.title || args.tool,
    kind: mapToDshKind(args.kind),
    ...(args.path ? { locations: [{ path: args.path }] } : {}),
    ...(args.input !== undefined ? { rawInput: args.input } : {}),
  }
}

function extractResultText(result: ToolResult): string {
  return result.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n')
}

function presentResult(args: CodexToolPayload, result: ToolResult): ToolResultView | undefined {
  if (result.isError) return undefined
  if (args.kind === 'terminal') {
    return { card: 'terminal', output: extractResultText(result) }
  }
  return undefined
}

export function createCodexTool(deps: CodexToolDeps): ToolDefinition {
  return defineTool({
    name: TOOL_NAME,
    description: 'Mirrors a tool call executed natively by Codex CLI (app-server). Do not invoke directly.',
    parameters: {
      callKey: { type: 'string', required: true, description: 'Codex thread item id.' },
      kind: { type: 'string', required: true, description: 'Normalized tool category.' },
      tool: { type: 'string', required: true, description: 'Tool name.' },
      title: { type: 'string', required: true, description: 'Human-readable summary.' },
      command: { type: 'string', description: 'Shell command if terminal execution.' },
      cwd: { type: 'string', description: 'Working directory.' },
      path: { type: 'string', description: 'Primary file or directory path.' },
      query: { type: 'string', description: 'Search query if search/web.' },
      server: { type: 'string', description: 'MCP server name if mcp tool call.' },
      diffs: { type: 'array', items: DIFF_ITEM_SCHEMA },
      input: { type: 'json', description: 'Raw input payload.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          exitCode: { type: 'json' },
          durationMs: { type: 'json' },
          diffs: { type: 'array', items: DIFF_ITEM_SCHEMA },
          failed: { type: 'boolean' },
        },
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: JSON.stringify({
            text: value.text,
            exitCode: value.exitCode ?? null,
            durationMs: value.durationMs ?? null,
            diffs: value.diffs ?? [],
            failed: value.failed ?? false,
          }),
        },
      ],
      presentationMeta: (_args, value) => ({
        exitCode: value.exitCode ?? null,
        durationMs: value.durationMs ?? null,
        diffs: (value.diffs ?? []).map((d) => ({ path: d.path, kind: d.kind, diff: d.diff })),
      }),
    },
    async execute(_args, exec) {
      let outcome: CodexToolResultPayload
      try {
        outcome = await deps.waitForTool(exec)
      } catch (err: unknown) {
        if (exec.signal.aborted) {
          const aborted = new HarnessError('codex tool aborted', TOOL_ABORTED, { cause: err })
          aborted.name = 'AbortError'
          throw aborted
        }
        throw err
      }
      if (outcome.failed) {
        const msg =
          outcome.text ||
          (outcome.exitCode != null ? `命令退出码 ${String(outcome.exitCode)}` : 'Codex 工具执行失败')
        throw new Error(msg)
      }
      return {
        text: outcome.text,
        exitCode: outcome.exitCode ?? null,
        durationMs: outcome.durationMs ?? null,
        diffs: (outcome.diffs ?? []).map((d) => ({ path: d.path, kind: d.kind, diff: d.diff })),
        failed: false,
      }
    },
    presentCall: (args) => presentCall(args as unknown as CodexToolPayload),
    presentResult: (args, res) => presentResult(args as unknown as CodexToolPayload, res),
  })
}
