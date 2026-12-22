/**
 * Tab 3: Features & UI ("功能与界面").
 * Controls Header Badge, rich tool cards, `/codex` slash commands, and auxiliary requests.
 * @module dsh-codex-link/client/sections/FeaturesUiTab
 */

import React, { useState } from 'react'
import type { StatusPayload } from '../../common/types.ts'
import { codexStore } from '../api.ts'
import { OnOffToggle, SettingRow } from '../ui.tsx'

export function FeaturesUiTab({ status }: { readonly status: StatusPayload }): React.ReactElement {
  const { config, models } = status
  const [showCommands, setShowCommands] = useState(false)

  return (
    <>
      <div className="cl-card">
        <div className="cl-card-title">界面显示</div>
        <SettingRow
          label="会话顶部状态徽标"
          desc="在对话顶部工具栏显示 Codex 状态与配额徽标，点击即可弹出本控制台（窄屏自动折叠文字）。"
          control={
            <OnOffToggle
              value={config.showHeaderBadge}
              onChange={(v) => void codexStore.updateConfig({ showHeaderBadge: v })}
            />
          }
        />
        <SettingRow
          label="顶栏显示 5h / 周额度百分比"
          desc="关闭后顶栏仅保留图标与状态点，更加简洁。"
          control={
            <OnOffToggle
              value={config.showHeaderQuota}
              onChange={(v) => void codexStore.updateConfig({ showHeaderQuota: v })}
            />
          }
        />
        <SettingRow
          label="精细化工具卡片 (codex_tool)"
          desc="接管 Codex 工具步骤渲染，按终端、文件 Diff、读取、搜索、MCP、网页搜索分别呈现可折叠卡片。"
          control={
            <OnOffToggle
              value={config.enableToolView}
              onChange={(v) => void codexStore.updateConfig({ enableToolView: v })}
            />
          }
        />
      </div>

      <div className="cl-card">
        <div className="cl-card-title">辅助模型请求（标题生成 / 摘要 / 审查）</div>
        <SettingRow
          label="允许 Codex 响应辅助请求"
          desc="开启后，DSH 发起的会话命名、上下文摘要等辅助请求会通过隔离的只读临时线程完成，不污染当前对话与工作区。"
          control={
            <OnOffToggle
              value={config.allowAuxiliary}
              onChange={(v) => void codexStore.updateConfig({ allowAuxiliary: v })}
            />
          }
        />
        <SettingRow
          label="辅助请求指定模型"
          desc="留空则跟随当前会话模型（默认使用 low 推理强度加快响应）。"
          control={
            <select
              className="cl-select"
              style={{ minWidth: 190 }}
              value={config.auxiliaryModel}
              disabled={!config.allowAuxiliary}
              onChange={(e) => void codexStore.updateConfig({ auxiliaryModel: e.target.value })}
            >
              <option value="">自动（跟随当前模型）</option>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName}
                </option>
              ))}
            </select>
          }
        />
      </div>

      <div className="cl-card">
        <div className="cl-card-title">
          <span>快捷斜杠命令 (/codex)</span>
          <button type="button" className="cl-btn" onClick={() => setShowCommands((v) => !v)}>
            {showCommands ? '收起说明' : '查看可用命令'}
          </button>
        </div>
        <SettingRow
          label="启用 /codex 命令"
          desc="关闭后重启插件生效。"
          control={
            <OnOffToggle
              value={config.slashCommandsEnabled}
              onChange={(v) => void codexStore.updateConfig({ slashCommandsEnabled: v })}
            />
          }
        />
        {showCommands ? (
          <div className="cl-tv-pre" style={{ marginTop: 4 }}>
            {[
              '/codex status                  查看状态、当前账号与额度概览',
              '/codex pool                    查看多账号池列表、配额与冷却状态',
              '/codex use <ID|别名|#序号>     切换当前主用账号',
              '/codex add-account [别名]      创建隔离沙箱并发起设备码登录',
              '/codex auth [ID|别名|#序号]    为指定账号发起设备码重登',
              '/codex quota [ID|all]          立即刷新单个或全部账号 5h/周额度',
              '/codex policy <策略>           切换策略 (manual_order | highest_quota | expiry_first | round_robin)',
              '/codex failover <on|off>       开启/关闭限流与失效自动切号',
              '/codex clear-cooldown [ID|all] 清除冷却与风控隔离状态',
              '/codex sync-ecosystem          同步主账号 Skills / MCP 配置至隔离号池',
              '/codex models                  刷新并列出可用 Codex 模型',
              '/codex mode <策略>             切换审批策略 (never | on-request | untrusted)',
              '/codex sandbox <模式>          切换沙箱模式 (workspace-write | danger-full-access | read-only)',
              '/codex effort <档位>           设置默认推理强度 (auto | low | medium | high | xhigh | max)',
              '/codex restart [ID]            重启常驻 codex app-server',
              '/codex session-clear           解绑当前会话的 Codex 原生线程',
            ].join('\n')}
          </div>
        ) : null}
      </div>
    </>
  )
}
