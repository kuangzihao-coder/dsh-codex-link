/**
 * `/codex` slash command handler for quick inspection, multi-account pool routing,
 * device-code login, ecosystem sync, and runtime control right from chat.
 * @module dsh-codex-link/transport/commands
 */

import { estimatedWindow, formatWindow } from '../common/context.ts'
import { formatRemainingDuration, formatResetCountdown } from '../common/format.ts'
import type {
  ApprovalMode,
  EcosystemSyncResult,
  LoginSessionView,
  PoolAccountView,
  PoolRoutingPolicy,
  SandboxMode,
  SessionStatsSnapshot,
  StatusPayload,
} from '../common/types.ts'

export interface DshCommandInvocation {
  readonly rawInput: string
  readonly sessionId?: string
}

export interface DshCommandResult {
  readonly kind: 'text' | 'error'
  readonly text: string
}

export interface DshCommandDefinition {
  readonly name: string
  readonly description: string
  readonly recordInput?: boolean
  readonly input?: { readonly hint?: string; readonly images?: boolean }
  readonly handler: (invocation: DshCommandInvocation) => Promise<DshCommandResult> | DshCommandResult
}

export interface CommandDeps {
  readonly getSessionStats: (sessionId: string) => SessionStatsSnapshot
  readonly getStatus: (refresh?: boolean) => Promise<StatusPayload>
  readonly refreshQuota: (accountId?: string, all?: boolean) => Promise<StatusPayload>
  readonly refreshModels: () => Promise<StatusPayload>
  readonly refreshEcosystem: () => Promise<StatusPayload>
  readonly syncEcosystem: () => Promise<{ sync: EcosystemSyncResult; status: StatusPayload }>
  readonly updateConfig: (patch: Record<string, unknown>) => Promise<StatusPayload>
  readonly restartRuntime: (accountId?: string) => Promise<StatusPayload>
  readonly clearSessionBinding: (sessionId: string) => void
  readonly resolveAccountId: (ref: string) => string | undefined
  readonly setActiveAccount: (accountId: string) => Promise<StatusPayload>
  readonly addSandboxAndStartDeviceLogin: (alias?: string) => Promise<{ accountId: string; alias: string; login: LoginSessionView }>
  readonly startDeviceLogin: (accountId: string) => Promise<LoginSessionView>
  readonly getLoginStatus: (accountId: string) => LoginSessionView | null
  readonly cancelLogin: (accountId: string) => Promise<StatusPayload>
  readonly updateAccount: (accountId: string, patch: { enabled?: boolean }) => Promise<StatusPayload>
  readonly removeAccount: (accountId: string) => Promise<StatusPayload>
  readonly clearCooldown: (accountId?: string) => Promise<StatusPayload>
}

const POLICY_LABELS: Record<PoolRoutingPolicy, string> = {
  manual_order: '手动顺次',
  highest_quota: '高额度优先',
  expiry_first: '快重置优先',
  round_robin: '均衡轮询',
}

function formatAccountLine(a: PoolAccountView, idx: number): string {
  const tags: string[] = []
  if (a.isActive) tags.push('⚡当前')
  else if (a.isPredictedNext) tags.push('下轮预计')
  if (a.isPrimary) tags.push('主账号')
  else if (a.managedSandbox) tags.push('沙箱')
  if (!a.enabled) tags.push('已停用')
  if (a.tosQuarantined) tags.push('🚫风控隔离')
  else if (a.authRequired && !a.account.authenticated) tags.push('⚠需登录')
  else if (a.cooldownUntilMs && a.cooldownUntilMs > Date.now()) {
    tags.push(`⏳冷却 ${formatRemainingDuration(a.cooldownUntilMs)}`)
  }
  const identity = a.account.authenticated
    ? `${a.account.emailMasked ?? (a.account.type === 'apiKey' ? 'OpenAI API Key' : a.account.type)} (${a.account.planType ?? a.account.type})`
    : '未登录'
  const q5 = a.quota.fiveHours ? `5h ${a.quota.fiveHours.remainingPercent}%` : null
  const qw = a.quota.weekly ? `周 ${a.quota.weekly.remainingPercent}%` : null
  const qText = [q5, qw].filter(Boolean).join(' / ') || (a.account.type === 'apiKey' ? 'API Key' : '无额度')
  return `- **#${idx + 1} ${a.alias}** (\`${a.id}\`) ${tags.length ? `[${tags.join(' · ')}]` : ''} — ${identity} · **${qText}**`
}

function formatStatusText(s: StatusPayload): string {
  const active = s.pool.accounts.find((a) => a.id === s.pool.activeAccountId)
  const lines: string[] = []
  lines.push(
    `**Codex Link v${s.pluginVersion}** · CLI ${s.runtime.version ?? '未探测'} · 状态：${s.health === 'ready' ? '就绪' : s.health === 'warn' ? '预警' : '异常'}`,
  )
  lines.push(
    `- **账号池**：共 ${s.pool.totalCount} 个账号（启用 ${s.pool.enabledCount} / 健康 ${s.pool.healthyCount}）· 策略 \`${POLICY_LABELS[s.pool.policy]}\` · 自动切号 \`${s.pool.autoFailover ? '开' : '关'}\``,
  )
  lines.push(
    `- **当前主用**：**${active?.alias ?? '主账号'}** · ${s.account.authenticated ? `${s.account.emailMasked ?? s.account.type} (${s.account.planType ?? '未知计划'})` : '未登录'}`,
  )
  if (s.quota.fiveHours) {
    lines.push(
      `- **5 小时额度**：剩余 **${s.quota.fiveHours.remainingPercent}%**（重置：${formatResetCountdown(s.quota.fiveHours.resetsAtSec)}）`,
    )
  }
  if (s.quota.weekly) {
    lines.push(
      `- **每周额度**：剩余 **${s.quota.weekly.remainingPercent}%**（重置：${formatResetCountdown(s.quota.weekly.resetsAtSec)}）`,
    )
  }
  lines.push(
    `- **运行通道**：\`${s.config.transportMode}\`（PID ${s.runtime.pid ?? '未启动'}，活跃会话 ${s.runtime.activeSessions}）`,
  )
  lines.push(
    `- **审批 / 沙箱**：\`${s.config.approvalPolicy}\` / \`${s.config.sandboxMode}\` · **默认推理**：\`${s.config.defaultEffort}\``,
  )
  lines.push(
    `- **模型目录**：${s.models.length} 个模型${s.config.selectedModels.length > 0 ? `（白名单 ${s.config.selectedModels.length} 个）` : '（全部显示）'}`,
  )
  return lines.join('\n')
}

export function createCodexCommand(deps: CommandDeps): DshCommandDefinition {
  return {
    name: 'codex',
    description: 'Codex Link 控制：多账号池、设备码登录、额度、模型、审批/沙箱、生态同步与重启',
    recordInput: false,
    input: {
      hint: '<status|usage|pool|use|add-account|auth|quota|policy|failover|clear-cooldown|sync-ecosystem|models|mode|sandbox|effort|ecosystem|restart|help>',
    },
    async handler(invocation) {
      const parts = invocation.rawInput.trim().split(/\s+/).filter(Boolean)
      const sub = (parts[0] ?? 'status').toLowerCase()
      const arg = parts[1]?.trim() ?? ''
      const rest = parts.slice(1).join(' ').trim()

      try {
        switch (sub) {
          case 'status': {
            const s = await deps.getStatus(true)
            return { kind: 'text', text: formatStatusText(s) }
          }
          case 'usage': {
            if (!invocation.sessionId) return { kind: 'text', text: '请在会话中使用 /codex usage。' }
            const stats = deps.getSessionStats(invocation.sessionId)
            const last = stats.lastUsage
            const count = (n: number | null) => n == null ? '暂无回报' : n.toLocaleString('en-US')
            const lines = ['**Codex 用量（token）**']
            if (last) {
              const input = last.inputTokens + last.cacheReadTokens + last.cacheWriteTokens
              lines.push(`- 最近一次请求共 ${count(last.totalTokens)}，含输入 ${count(input)}、输出 ${count(last.outputTokens)}`)
              if (last.contextWindow) {
                const pct = (100 * last.totalTokens / last.contextWindow).toFixed(1)
                lines.push(`- 有效窗口 ${count(last.contextWindow)}，最近一次请求占 ${pct}%`)
              }
            } else {
              lines.push('- 暂无单次请求数据')
            }
            lines.push(`- 当前 Codex 线程累计 ${count(stats.threadTotalTokens)}（含重复读取的历史）`)
            return { kind: 'text', text: lines.join('\n') }
          }
          case 'pool': {
            const s = await deps.getStatus(false)
            const header = `**Codex 多账号池（${s.pool.enabledCount}/${s.pool.totalCount} 启用 · ${s.pool.healthyCount} 健康 · 策略：${POLICY_LABELS[s.pool.policy]} · 自动切号：${s.pool.autoFailover ? '开' : '关'}）**`
            const rows = s.pool.accounts.map((a, idx) => formatAccountLine(a, idx))
            if (s.pool.lastFailover) {
              rows.push(
                `\n> 最近一次自动切号：\`${s.pool.lastFailover.fromAccountId}\` → \`${s.pool.lastFailover.toAccountId}\`（${s.pool.lastFailover.reason}）`,
              )
            }
            return { kind: 'text', text: [header, ...rows].join('\n') }
          }
          case 'use': {
            if (!rest) return { kind: 'text', text: '用法：`/codex use <账号ID|别名|#序号>`（先执行 `/codex pool` 查看）' }
            const id = deps.resolveAccountId(rest)
            if (!id) return { kind: 'error', text: `未找到匹配账号：${rest}` }
            const s = await deps.setActiveAccount(id)
            const picked = s.pool.accounts.find((a) => a.id === id)
            return { kind: 'text', text: `已将当前主用 Codex 账号切换为 **${picked?.alias ?? id}** (\`${id}\`)。` }
          }
          case 'add-account': {
            const { accountId, alias, login } = await deps.addSandboxAndStartDeviceLogin(rest || undefined)
            return {
              kind: 'text',
              text: [
                `已创建隔离沙箱账号 **${alias}** (\`${accountId}\`) 并生成设备登录码：`,
                `1. 在任意浏览器打开：${login.verificationUrl ?? 'https://auth.openai.com/codex/device'}`,
                `2. 输入一次性设备码：**\`${login.userCode ?? ''}\`**`,
                `3. 授权完成后将自动同步身份与配额；也可运行 \`/codex auth-status ${accountId}\` 查看进度。`,
              ].join('\n'),
            }
          }
          case 'auth': {
            const s = await deps.getStatus(false)
            const id = rest ? deps.resolveAccountId(rest) : s.pool.activeAccountId
            if (!id) return { kind: 'error', text: `未找到匹配账号：${rest}` }
            const login = await deps.startDeviceLogin(id)
            return {
              kind: 'text',
              text: [
                `已为账号 \`${id}\` 发起设备码登录：`,
                `1. 打开：${login.verificationUrl ?? 'https://auth.openai.com/codex/device'}`,
                `2. 输入设备码：**\`${login.userCode ?? ''}\`**`,
                `3. 授权完成后自动生效（运行 \`/codex auth-status ${id}\` 查看结果）。`,
              ].join('\n'),
            }
          }
          case 'auth-status': {
            const s = await deps.getStatus(false)
            const id = rest ? deps.resolveAccountId(rest) : s.pool.activeAccountId
            if (!id) return { kind: 'error', text: `未找到匹配账号：${rest}` }
            const st = deps.getLoginStatus(id)
            if (!st) {
              const acc = s.pool.accounts.find((a) => a.id === id)
              return {
                kind: 'text',
                text: `账号 \`${id}\` 当前无进行中的登录流程（登录态：${acc?.account.authenticated ? '已登录' : '未登录'}）。`,
              }
            }
            return {
              kind: 'text',
              text: `账号 \`${id}\` 登录状态：**${st.status}**${st.userCode ? ` · 设备码 \`${st.userCode}\`` : ''}${st.error ? ` · 错误：${st.error}` : ''}`,
            }
          }
          case 'auth-cancel': {
            const s = await deps.getStatus(false)
            const id = rest ? deps.resolveAccountId(rest) : s.pool.activeAccountId
            if (!id) return { kind: 'error', text: `未找到匹配账号：${rest}` }
            await deps.cancelLogin(id)
            return { kind: 'text', text: `已取消账号 \`${id}\` 的待完成登录。` }
          }
          case 'policy': {
            const valid: PoolRoutingPolicy[] = ['manual_order', 'highest_quota', 'expiry_first', 'round_robin']
            if (!arg || !valid.includes(arg as PoolRoutingPolicy)) {
              return { kind: 'text', text: '用法：`/codex policy <manual_order|highest_quota|expiry_first|round_robin>`' }
            }
            await deps.updateConfig({ poolPolicy: arg })
            return { kind: 'text', text: `已将号池调度策略切换为 **${POLICY_LABELS[arg as PoolRoutingPolicy]}** (\`${arg}\`)。` }
          }
          case 'failover': {
            if (arg !== 'on' && arg !== 'off') {
              return { kind: 'text', text: '用法：`/codex failover <on|off>`' }
            }
            await deps.updateConfig({ autoFailover: arg === 'on' })
            return { kind: 'text', text: `已${arg === 'on' ? '开启' : '关闭'}限流与失效自动切号。` }
          }
          case 'clear-cooldown': {
            if (!rest || rest.toLowerCase() === 'all') {
              await deps.clearCooldown()
              return { kind: 'text', text: '已清除号池内所有账号的冷却与隔离状态。' }
            }
            const id = deps.resolveAccountId(rest)
            if (!id) return { kind: 'error', text: `未找到匹配账号：${rest}` }
            await deps.clearCooldown(id)
            return { kind: 'text', text: `已清除账号 \`${id}\` 的冷却/隔离状态。` }
          }
          case 'enable-account': {
            const id = deps.resolveAccountId(rest)
            if (!id) return { kind: 'error', text: '用法：`/codex enable-account <账号ID|别名|#序号>`' }
            await deps.updateAccount(id, { enabled: true })
            return { kind: 'text', text: `已启用账号 \`${id}\`。` }
          }
          case 'disable-account': {
            const id = deps.resolveAccountId(rest)
            if (!id) return { kind: 'error', text: '用法：`/codex disable-account <账号ID|别名|#序号>`' }
            await deps.updateAccount(id, { enabled: false })
            return { kind: 'text', text: `已停用账号 \`${id}\`。` }
          }
          case 'remove-account': {
            const id = deps.resolveAccountId(rest)
            if (!id) return { kind: 'error', text: '用法：`/codex remove-account <账号ID|别名|#序号>`' }
            await deps.removeAccount(id)
            return { kind: 'text', text: `已移除账号 \`${id}\`。` }
          }
          case 'quota': {
            const targetId = rest && rest.toLowerCase() !== 'all' ? deps.resolveAccountId(rest) : undefined
            const s = await deps.refreshQuota(targetId, !targetId)
            const list = targetId ? s.pool.accounts.filter((a) => a.id === targetId) : s.pool.accounts
            const rows = list.map((a, idx) => {
              const five = a.quota.fiveHours
                ? `5h 剩余 **${a.quota.fiveHours.remainingPercent}%** (${formatResetCountdown(a.quota.fiveHours.resetsAtSec)})`
                : '5h 未提供'
              const week = a.quota.weekly
                ? `周剩余 **${a.quota.weekly.remainingPercent}%** (${formatResetCountdown(a.quota.weekly.resetsAtSec)})`
                : '周未提供'
              return `- **#${idx + 1} ${a.alias}**${a.isActive ? ' [当前]' : ''}：${a.account.type === 'apiKey' ? 'API Key（按量计费）' : `${five} · ${week}`}`
            })
            return { kind: 'text', text: ['**Codex 账号池配额（已刷新）**', ...rows].join('\n') }
          }
          case 'models': {
            const s = await deps.refreshModels()
            const rows = s.models.map((m) =>
              [
                `- \`${m.id}\` (${m.displayName})${m.isDefault ? ' **[默认]**' : ''}`,
                `API 上限 ${formatWindow(m.officialContextWindow)}`,
                `Codex 上限 ${formatWindow(m.maxContextWindow)}`,
                `默认 ${formatWindow(m.contextWindow)}`,
                `预计有效 ${formatWindow(estimatedWindow(m, s.config.contextWindowMode))}`,
                `最近回报 ${formatWindow(m.observedContextWindow)}`,
                `推理：${m.efforts.join('/')}`,
              ].join(' · '),
            )
            return { kind: 'text', text: `**Codex 可用模型（${s.models.length}）**\n${rows.join('\n')}` }
          }
          case 'mode': {
            const valid: ApprovalMode[] = ['never', 'on-request', 'untrusted']
            if (!arg || !valid.includes(arg as ApprovalMode)) {
              return { kind: 'text', text: '用法：`/codex mode <never|on-request|untrusted>`' }
            }
            await deps.updateConfig({ approvalPolicy: arg })
            return { kind: 'text', text: `已将 Codex 审批策略切换为 \`${arg}\`（下轮立即生效）。` }
          }
          case 'sandbox': {
            const valid: SandboxMode[] = ['danger-full-access', 'workspace-write', 'read-only']
            if (!arg || !valid.includes(arg as SandboxMode)) {
              return { kind: 'text', text: '用法：`/codex sandbox <danger-full-access|workspace-write|read-only>`' }
            }
            await deps.updateConfig({ sandboxMode: arg })
            return { kind: 'text', text: `已将 Codex 终端沙箱切换为 \`${arg}\`（下轮立即生效）。` }
          }
          case 'effort': {
            if (!arg) return { kind: 'text', text: '用法：`/codex effort <auto|low|medium|high|xhigh|max>`' }
            await deps.updateConfig({ defaultEffort: arg })
            return { kind: 'text', text: `已将 Codex 默认推理强度设置为 \`${arg}\`。` }
          }
          case 'ecosystem': {
            const s = await deps.refreshEcosystem()
            const eco = s.ecosystem
            if (!eco) return { kind: 'error', text: '无法读取 Codex 本地生态信息。' }
            return {
              kind: 'text',
              text: [
                '**Codex 本地生态**',
                `- MCP 服务 (${eco.mcpServers.length})：${eco.mcpServers.map((m) => m.name).join(', ') || '无'}`,
                `- Skills (${eco.skills.length})：${eco.skills.slice(0, 12).map((k) => k.name).join(', ') || '无'}${eco.skills.length > 12 ? ` …等 ${eco.skills.length} 项` : ''}`,
                `- 插件 (${eco.plugins.length})：${eco.plugins.map((p) => p.name).join(', ') || '无'}`,
              ].join('\n'),
            }
          }
          case 'sync-ecosystem': {
            const { sync } = await deps.syncEcosystem()
            if (sync.targetCount === 0) {
              return { kind: 'text', text: '当前号池暂无隔离沙箱账号需要同步（主账号已直接使用宿主目录）。' }
            }
            return {
              kind: 'text',
              text: `已将主账号定制生态同步至 **${sync.syncedCount}/${sync.targetCount}** 个隔离沙箱（config.toml: ${sync.configCopied ? '已同步' : '无'} · Skills: ${sync.skillsCopied} · 插件目录: ${sync.pluginsCopied}，严格排除凭据与数据库）。`,
            }
          }
          case 'restart': {
            const targetId = rest ? deps.resolveAccountId(rest) : undefined
            const s = await deps.restartRuntime(targetId)
            return {
              kind: 'text',
              text: `已重启 Codex app-server${targetId ? ` (\`${targetId}\`)` : '（全部运行中实例）'}（主用 PID ${s.runtime.pid ?? '就绪中'}，版本 ${s.runtime.version ?? '未知'}）。`,
            }
          }
          case 'session-clear': {
            if (!invocation.sessionId) {
              return { kind: 'error', text: '当前不在会话中，无法重置线程绑定。' }
            }
            deps.clearSessionBinding(invocation.sessionId)
            return { kind: 'text', text: '已清除当前会话的 Codex 原生线程绑定，下一条消息将开启全新 Codex 线程。' }
          }
          case 'help':
          default:
            return {
              kind: 'text',
              text: [
                '**`/codex` 快捷命令（支持多账号池）**',
                '- `/codex usage` — 查看单次用量、有效窗口及线程累计用量',
                '- `/codex status` — 查看状态、当前账号与额度概览',
                '- `/codex pool` — 查看账号池全部账号、额度与冷却状态',
                '- `/codex use <ID|别名|#序号>` — 切换当前主用账号',
                '- `/codex add-account [别名]` — 新建隔离沙箱并发起设备码登录',
                '- `/codex auth [ID|别名|#序号]` — 为指定账号发起设备码重新登录',
                '- `/codex auth-status` / `auth-cancel` — 查询或取消进行中的登录',
                '- `/codex quota [ID|all]` — 刷新单个或全部账号 5h/周配额',
                '- `/codex policy <manual_order|highest_quota|expiry_first|round_robin>` — 切换路由策略',
                '- `/codex failover <on|off>` — 开启/关闭限流自动切号',
                '- `/codex clear-cooldown [ID|all]` — 清除冷却与隔离状态',
                '- `/codex enable-account` / `disable-account` / `remove-account` — 启停或删除备用账号',
                '- `/codex sync-ecosystem` — 将主账号 Skills / MCP 配置同步至隔离沙箱',
                '- `/codex models` · `mode` · `sandbox` · `effort` · `ecosystem` · `restart` · `session-clear`',
              ].join('\n'),
            }
        }
      } catch (err) {
        return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}
