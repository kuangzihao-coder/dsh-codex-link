/**
 * Tab 4: Runtime & Ecosystem ("运行与生态").
 * Controls approval policy, sandbox mode, transport channel, proxy/binary/CODEX_HOME,
 * per-account app-server processes, extra writable dirs, local Codex MCP/Skills/Plugins,
 * and multi-account whitelist customization synchronization.
 * @module dsh-codex-link/client/sections/RuntimeEcoTab
 */

import React, { useEffect, useState } from 'react'
import type { ApprovalMode, SandboxMode, StatusPayload, TransportMode } from '../../common/types.ts'
import { codexStore } from '../api.ts'
import { RefreshIcon } from '../icons.tsx'
import { OnOffToggle, Segmented, SettingRow } from '../ui.tsx'

const APPROVAL_OPTIONS: readonly { value: ApprovalMode; label: string }[] = [
  { value: 'never', label: '跳过审批 (never)' },
  { value: 'on-request', label: '按需询问 (on-request)' },
  { value: 'untrusted', label: '严格询问' },
]

const SANDBOX_OPTIONS: readonly { value: SandboxMode; label: string }[] = [
  { value: 'workspace-write', label: '工作区可写' },
  { value: 'danger-full-access', label: '完全访问' },
  { value: 'read-only', label: '只读模式' },
]

const TRANSPORT_OPTIONS: readonly { value: TransportMode; label: string }[] = [
  { value: 'app-server', label: 'app-server 常驻 (默认)' },
  { value: 'exec', label: 'exec 单轮' },
]

export function RuntimeEcoTab({
  status,
  busyAction,
}: {
  readonly status: StatusPayload
  readonly busyAction: string | null
}): React.ReactElement {
  const { config, runtime, ecosystem, pool } = status
  const [proxyDraft, setProxyDraft] = useState(config.proxyUrl)
  const [binDraft, setBinDraft] = useState(config.codexBin)
  const [homeDraft, setHomeDraft] = useState(config.codexHome)
  const [dirsDraft, setDirsDraft] = useState(config.addDirs.join('\n'))
  const [ecoExpanded, setEcoExpanded] = useState(true)

  useEffect(() => {
    setProxyDraft(config.proxyUrl)
    setBinDraft(config.codexBin)
    setHomeDraft(config.codexHome)
    setDirsDraft(config.addDirs.join('\n'))
  }, [config.proxyUrl, config.codexBin, config.codexHome, config.addDirs])

  useEffect(() => {
    if (!ecosystem && busyAction !== 'ecosystem') {
      void codexStore.refreshEcosystem()
    }
  }, [ecosystem, busyAction])

  const scanningEco = busyAction === 'ecosystem'
  const syncingEco = busyAction === 'sync-ecosystem'
  const restarting = busyAction === 'restart'
  const processes = runtime.processes ?? []
  const runningProcs = processes.filter((p) => p.running).length
  const sandboxCount = pool.accounts.filter((a) => !a.isPrimary && a.managedSandbox).length

  return (
    <>
      {/* Execution & Safety */}
      <div className="cl-card">
        <div className="cl-card-title">
          <span>执行与安全</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className={`cl-pill ${runningProcs > 0 || runtime.running ? 'cl-pill-green' : 'cl-pill-neutral'}`}>
              {runningProcs > 1
                ? `常驻中 · ${runningProcs} 进程 · ${runtime.activeSessions} 会话`
                : runtime.running
                  ? `常驻中 · PID ${runtime.pid} · ${runtime.activeSessions} 会话`
                  : '待命（按需拉起）'}
            </span>
            <button
              type="button"
              className="cl-btn"
              disabled={restarting}
              onClick={() => void codexStore.restartRuntime()}
            >
              <RefreshIcon size={12} spinning={restarting} />
              {processes.length > 1 ? '重启全部服务' : '重启服务'}
            </button>
          </div>
        </div>

        {/* Multi-account daemon process list */}
        {processes.length > 1 ? (
          <div className="cl-proc-list">
            {processes.map((proc) => (
              <div key={proc.accountId} className="cl-proc-row">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span className={`cl-badge-dot ${proc.running ? 'cl-dot-ready' : 'cl-dot-warn'}`} />
                  <strong>{proc.alias}</strong>
                  <span className="cl-row-desc">
                    {proc.running ? `PID ${proc.pid} · ${proc.activeSessions} 会话` : '待命（空闲休眠）'}
                  </span>
                  {proc.lastError ? <span className="cl-pill cl-pill-red">异常</span> : null}
                </div>
                <button
                  type="button"
                  className="cl-btn cl-btn-sm"
                  disabled={busyAction === `restart:${proc.accountId}`}
                  onClick={() => void codexStore.restartRuntime(proc.accountId)}
                >
                  重启
                </button>
              </div>
            ))}
          </div>
        ) : null}

        <SettingRow
          label="启用 Codex 提供方路由"
          desc="关闭后会临时从 /model 列表隐藏 Codex，不影响 dsh-ccgui 或其他插件。"
          control={
            <OnOffToggle
              value={config.enabled}
              onChange={(v) => void codexStore.updateConfig({ enabled: v })}
            />
          }
        />

        <SettingRow
          label="执行权限策略"
          desc="never = 全自动免审；on-request / untrusted = Codex 发起敏感操作时弹出 DSH 原生审批卡片。"
          control={
            <Segmented
              value={config.approvalPolicy}
              options={APPROVAL_OPTIONS}
              onChange={(v) => void codexStore.updateConfig({ approvalPolicy: v })}
            />
          }
        />

        <SettingRow
          label="终端沙箱模式"
          desc="控制 Codex 执行 shell 命令与写入文件时的隔离范围。"
          control={
            <Segmented
              value={config.sandboxMode}
              options={SANDBOX_OPTIONS}
              onChange={(v) => void codexStore.updateConfig({ sandboxMode: v })}
            />
          }
        />

        <SettingRow
          label="执行传输通道"
          desc="app-server 保持常驻 JSON-RPC 毫秒级响应、流式工具卡片与实时额度推送；exec 为单轮短进程兜底。"
          control={
            <Segmented
              value={config.transportMode}
              options={TRANSPORT_OPTIONS}
              onChange={(v) => void codexStore.updateConfig({ transportMode: v })}
            />
          }
        />

        <SettingRow
          label="全局默认网络代理 URL"
          desc="未设置独立代理的账号统一使用此 HTTP/HTTPS/SOCKS5 代理（留空沿用宿主环境）。单账号可在「账号与配额」中覆盖。"
          control={
            <div className="cl-inline-form">
              <input
                type="text"
                className="cl-input"
                placeholder="例如 http://127.0.0.1:7890"
                value={proxyDraft}
                onChange={(e) => setProxyDraft(e.target.value)}
              />
              <button
                type="button"
                className="cl-btn"
                onClick={() => void codexStore.updateConfig({ proxyUrl: proxyDraft.trim() })}
              >
                保存
              </button>
            </div>
          }
        />

        <SettingRow
          label="Codex 可执行文件路径"
          desc={`留空自动探测（当前：${runtime.codexBin}）。`}
          control={
            <div className="cl-inline-form">
              <input
                type="text"
                className="cl-input"
                placeholder="留空自动探测 codex"
                value={binDraft}
                onChange={(e) => setBinDraft(e.target.value)}
              />
              <button
                type="button"
                className="cl-btn"
                onClick={() => void codexStore.updateConfig({ codexBin: binDraft.trim() })}
              >
                保存
              </button>
            </div>
          }
        />

        <SettingRow
          label="主账号目录 (CODEX_HOME)"
          desc="留空直接沿用宿主默认登录目录，无需重新登录；备用账号自动使用独立隔离沙箱。"
          control={
            <div className="cl-inline-form">
              <input
                type="text"
                className="cl-input"
                placeholder={runtime.codexHome ?? '默认 ~/.codex'}
                value={homeDraft}
                onChange={(e) => setHomeDraft(e.target.value)}
              />
              <button
                type="button"
                className="cl-btn"
                onClick={() => void codexStore.updateConfig({ codexHome: homeDraft.trim() })}
              >
                保存
              </button>
            </div>
          }
        />

        <div className="cl-row" style={{ alignItems: 'flex-start' }}>
          <div className="cl-row-text">
            <div className="cl-row-label">附加可写目录 (--add-dir)</div>
            <div className="cl-row-desc">每行一个目录，workspace-write 沙箱下允许额外读写这些路径。</div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 260 }}>
            <textarea
              rows={2}
              className="cl-textarea"
              placeholder="<共享目录路径>"
              value={dirsDraft}
              onChange={(e) => setDirsDraft(e.target.value)}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="cl-btn"
                onClick={() =>
                  void codexStore.updateConfig({
                    addDirs: dirsDraft
                      .split(/\r?\n|,/)
                      .map((s) => s.trim())
                      .filter(Boolean),
                  })
                }
              >
                保存目录
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Local Codex Ecosystem + Multi-Account Sync */}
      <div className="cl-card">
        <div className="cl-card-title">
          <span>Codex 本地生态与号池同步</span>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="cl-btn"
              disabled={syncingEco || sandboxCount === 0}
              title={sandboxCount === 0 ? '添加隔离沙箱备用账号后可用' : '将主账号 Skills / MCP 配置同步至全部隔离沙箱'}
              onClick={() => void codexStore.syncEcosystem()}
            >
              <RefreshIcon size={12} spinning={syncingEco} />
              {syncingEco ? '同步中…' : `同步至号池 (${sandboxCount})`}
            </button>
            <button
              type="button"
              className="cl-btn"
              disabled={scanningEco}
              onClick={() => void codexStore.refreshEcosystem()}
            >
              <RefreshIcon size={12} spinning={scanningEco} />
              {scanningEco ? '扫描中…' : '重新扫描'}
            </button>
            <button type="button" className="cl-btn" onClick={() => setEcoExpanded((v) => !v)}>
              {ecoExpanded ? '收起' : '展开'}
            </button>
          </div>
        </div>

        <SettingRow
          label="自动同步主账号定制生态至隔离沙箱"
          desc="新建或登录备用沙箱账号时，按白名单镜像 config.toml、用户 Skills 与插件缓存；严格排除 auth.json、Token、私钥与会话数据库。"
          control={
            <OnOffToggle
              value={config.syncAccountCustomizations}
              onChange={(v) => void codexStore.updateConfig({ syncAccountCustomizations: v })}
            />
          }
        />

        {ecosystem?.lastSync ? (
          <div className="cl-banner cl-banner-info">
            最近同步：已同步至 {ecosystem.lastSync.syncedCount}/{ecosystem.lastSync.targetCount} 个隔离沙箱
            （config.toml: {ecosystem.lastSync.configCopied ? '已同步' : '无'} · Skills: {ecosystem.lastSync.skillsCopied} · 插件目录: {ecosystem.lastSync.pluginsCopied}）
          </div>
        ) : null}

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <span className="cl-pill cl-pill-blue">MCP 服务 ({ecosystem?.mcpServers.length ?? 0})</span>
          <span className="cl-pill cl-pill-violet">Skills ({ecosystem?.skills.length ?? 0})</span>
          <span className="cl-pill cl-pill-green">插件 ({ecosystem?.plugins.length ?? 0})</span>
        </div>

        {ecosystem?.error ? <div className="cl-banner cl-banner-warn">{ecosystem.error}</div> : null}

        {ecoExpanded && ecosystem ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="cl-quota-well" style={{ gap: 6 }}>
              <div style={{ fontWeight: 600, fontSize: 12 }}>MCP 服务 ({ecosystem.mcpServers.length})</div>
              {ecosystem.mcpServers.length === 0 ? (
                <div className="cl-row-desc">未配置外部 MCP 服务</div>
              ) : (
                <div className="cl-row-desc">
                  {ecosystem.mcpServers.map((m) => `${m.name}${m.toolCount > 0 ? ` (${m.toolCount} 工具)` : ''}`).join(' · ')}
                </div>
              )}
            </div>

            <div className="cl-quota-well" style={{ gap: 6 }}>
              <div style={{ fontWeight: 600, fontSize: 12 }}>Skills ({ecosystem.skills.length})</div>
              {ecosystem.skills.length === 0 ? (
                <div className="cl-row-desc">未发现本地 Skills</div>
              ) : (
                <div className="cl-row-desc">
                  {ecosystem.skills.slice(0, 24).map((s) => s.name).join(', ')}
                  {ecosystem.skills.length > 24 ? ` …等共 ${ecosystem.skills.length} 项` : ''}
                </div>
              )}
            </div>

            {ecosystem.plugins.length > 0 ? (
              <div className="cl-quota-well" style={{ gap: 6 }}>
                <div style={{ fontWeight: 600, fontSize: 12 }}>已安装插件 ({ecosystem.plugins.length})</div>
                <div className="cl-row-desc">
                  {ecosystem.plugins.map((p) => `${p.name} (${p.marketplace})`).join(' · ')}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </>
  )
}
