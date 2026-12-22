/**
 * Tab 1: Multi-Account Pool & Quota ("账号与配额").
 * Mirrors dsh-agy-link's clean card aesthetic with multi-account CODEX_HOME sandboxes,
 * 3-tab onboarding (Device Code / API Key / auth.json & Local Dir), per-account proxy,
 * reorderable priority, quota-aware scheduling policy, auto-failover, and 5h/weekly bars.
 * @module dsh-codex-link/client/sections/AccountQuotaTab
 */

import React, { useState } from 'react'
import { formatRemainingDuration, formatResetCountdown } from '../../common/format.ts'
import type {
  ApiKeyFallbackMode,
  LoginSessionView,
  PoolAccountView,
  PoolRoutingPolicy,
  StatusPayload,
} from '../../common/types.ts'
import { codexStore } from '../api.ts'
import { RefreshIcon } from '../icons.tsx'
import { OnOffToggle, QuotaBar, Segmented, SettingRow } from '../ui.tsx'

const POLL_OPTIONS = [
  { value: '0', label: '关闭' },
  { value: String(5 * 60_000), label: '5 分钟' },
  { value: String(15 * 60_000), label: '15 分钟' },
  { value: String(30 * 60_000), label: '30 分钟' },
  { value: String(60 * 60_000), label: '60 分钟' },
] as const

const POLICY_OPTIONS: readonly { value: PoolRoutingPolicy; label: string }[] = [
  { value: 'manual_order', label: '手动顺次' },
  { value: 'highest_quota', label: '高额度优先' },
  { value: 'expiry_first', label: '快重置优先' },
  { value: 'round_robin', label: '均衡轮询' },
]

const API_FALLBACK_OPTIONS: readonly { value: ApiKeyFallbackMode; label: string }[] = [
  { value: 'after_chatgpt', label: 'ChatGPT 耗尽后兜底' },
  { value: 'mixed_order', label: '按顺序混排' },
]

function formatClock(ms: number): string {
  if (!ms) return '尚未同步'
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function copyToClipboard(text: string): void {
  if (typeof navigator !== 'undefined' && navigator.clipboard) {
    void navigator.clipboard.writeText(text).catch(() => {})
  }
}

function LiveLoginBox({ login }: { readonly login: LoginSessionView }): React.ReactElement {
  const [copied, setCopied] = useState(false)

  if (login.status === 'completed') {
    return (
      <div className="cl-banner cl-banner-info">
        ✓ 登录授权已完成，正在自动同步账号信息与配额。
      </div>
    )
  }
  if (login.status === 'failed') {
    return (
      <div className="cl-banner cl-banner-error">
        登录失败：{login.error ?? '授权未完成或已过期，请重新发起登录。'}
      </div>
    )
  }
  if (login.status === 'canceled') {
    return <div className="cl-banner cl-banner-warn">已取消本次登录流程。</div>
  }

  return (
    <div className="cl-device-box">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <strong style={{ fontSize: 12.5 }}>
          {login.mode === 'device' ? '设备码授权进行中（支持 NAS / 远程浏览器）' : '浏览器 OAuth 授权进行中'}
        </strong>
        <button
          type="button"
          className="cl-btn cl-btn-sm"
          onClick={() => void codexStore.cancelAccountLogin(login.accountId, login.loginId)}
        >
          取消登录
        </button>
      </div>

      {login.mode === 'device' ? (
        <>
          <div className="cl-row-desc">
            第 1 步：点击打开授权页面{' '}
            <a
              href={login.verificationUrl ?? 'https://auth.openai.com/codex/device'}
              target="_blank"
              rel="noreferrer"
              style={{ color: '#2563eb', fontWeight: 500 }}
            >
              {login.verificationUrl ?? 'https://auth.openai.com/codex/device'}
            </a>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span className="cl-row-desc">第 2 步：输入一次性设备码</span>
            <span className="cl-device-code">{login.userCode}</span>
            <button
              type="button"
              className="cl-btn cl-btn-primary cl-btn-sm"
              onClick={() => {
                if (login.userCode) {
                  copyToClipboard(login.userCode)
                  setCopied(true)
                  setTimeout(() => setCopied(false), 1800)
                }
              }}
            >
              {copied ? '✓ 已复制' : '复制设备码'}
            </button>
          </div>
        </>
      ) : (
        <div className="cl-row-desc" style={{ wordBreak: 'break-all' }}>
          请在本机浏览器打开链接完成登录：{' '}
          <a href={login.authUrl} target="_blank" rel="noreferrer" style={{ color: '#2563eb', fontWeight: 500 }}>
            打开 OpenAI 登录页 ↗
          </a>
        </div>
      )}

      <div className="cl-row-desc">等待浏览器完成授权（每 2.5 秒自动检测，授权后将自动写入该账号独立沙箱）…</div>
    </div>
  )
}

type AddTab = 'device' | 'apiKey' | 'import'

function AddAccountPanel({
  busy,
  onDone,
}: {
  readonly busy: boolean
  readonly onDone: () => void
}): React.ReactElement {
  const [subTab, setSubTab] = useState<AddTab>('device')
  const [importKind, setImportKind] = useState<'authJson' | 'linkDir'>('authJson')
  const [alias, setAlias] = useState('')
  const [proxyUrl, setProxyUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [authJson, setAuthJson] = useState('')
  const [codexHome, setCodexHome] = useState('')
  const [localErr, setLocalErr] = useState<string | null>(null)

  const submit = async (mode: 'device' | 'oauth' | 'apiKey' | 'importAuthJson' | 'linkDir') => {
    setLocalErr(null)
    if (mode === 'apiKey' && !apiKey.trim()) {
      setLocalErr('请填写 OpenAI API Key')
      return
    }
    if (mode === 'importAuthJson' && !authJson.trim()) {
      setLocalErr('请粘贴 auth.json 内容')
      return
    }
    if (mode === 'linkDir' && !codexHome.trim()) {
      setLocalErr('请填写本机已有的 CODEX_HOME 绝对目录路径')
      return
    }
    const res = await codexStore.addAccount({
      mode,
      alias: alias.trim() || undefined,
      proxyUrl: proxyUrl.trim() || undefined,
      apiKey: mode === 'apiKey' ? apiKey.trim() : undefined,
      authJson: mode === 'importAuthJson' ? authJson.trim() : undefined,
      codexHome: mode === 'linkDir' ? codexHome.trim() : undefined,
    })
    if (res.ok) {
      onDone()
    } else if (res.error) {
      setLocalErr(res.error)
    }
  }

  return (
    <div className="cl-card cl-card-active">
      <div className="cl-card-title">
        <span>添加 Codex 账号 / API 密钥</span>
        <button type="button" className="cl-btn cl-btn-sm" onClick={onDone}>
          收起
        </button>
      </div>

      <div>
        <div className="cl-subtabs" role="tablist">
          <button
            type="button"
            className={`cl-subtab-btn${subTab === 'device' ? ' cl-subtab-on' : ''}`}
            onClick={() => setSubTab('device')}
          >
            设备码登录 (推荐)
          </button>
          <button
            type="button"
            className={`cl-subtab-btn${subTab === 'apiKey' ? ' cl-subtab-on' : ''}`}
            onClick={() => setSubTab('apiKey')}
          >
            OpenAI API Key
          </button>
          <button
            type="button"
            className={`cl-subtab-btn${subTab === 'import' ? ' cl-subtab-on' : ''}`}
            onClick={() => setSubTab('import')}
          >
            导入凭据 / 关联目录
          </button>
        </div>
      </div>

      <div className="cl-grid-2">
        <div className="cl-field">
          <label className="cl-field-label">账号别名（可选）</label>
          <input
            type="text"
            className="cl-input"
            placeholder="例如：Plus 备用号 / 公司 Team"
            value={alias}
            onChange={(e) => setAlias(e.target.value)}
          />
        </div>
        <div className="cl-field">
          <label className="cl-field-label">独立代理 URL（可选）</label>
          <input
            type="text"
            className="cl-input"
            placeholder="留空沿用全局代理，如 http://127.0.0.1:7891"
            value={proxyUrl}
            onChange={(e) => setProxyUrl(e.target.value)}
          />
        </div>
      </div>

      {subTab === 'device' ? (
        <>
          <div className="cl-row-desc">
            将在 <code>$DSH_HOME/codex-link/accounts/</code> 下创建完全隔离的 <code>CODEX_HOME</code> 沙箱，互不干扰主账号登录态。设备码模式可在手机或任意电脑浏览器中完成授权，非常适合 NAS / 远程访问场景。
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="cl-btn cl-btn-primary"
              disabled={busy}
              onClick={() => void submit('device')}
            >
              {busy ? '正在生成设备码…' : '创建沙箱并获取设备码'}
            </button>
            <button
              type="button"
              className="cl-btn"
              disabled={busy}
              onClick={() => void submit('oauth')}
            >
              改用本机浏览器 OAuth
            </button>
          </div>
        </>
      ) : null}

      {subTab === 'apiKey' ? (
        <>
          <div className="cl-field">
            <label className="cl-field-label">OpenAI API Key</label>
            <input
              type="password"
              className="cl-input"
              placeholder="sk-..."
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
            <span className="cl-field-hint">密钥仅写入该账号隔离沙箱的 0600 权限 auth.json，不会回传浏览器。</span>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="cl-btn cl-btn-primary"
              disabled={busy}
              onClick={() => void submit('apiKey')}
            >
              {busy ? '正在校验…' : '添加 API Key 账号'}
            </button>
          </div>
        </>
      ) : null}

      {subTab === 'import' ? (
        <>
          <Segmented
            value={importKind}
            options={[
              { value: 'authJson', label: '粘贴 auth.json 内容' },
              { value: 'linkDir', label: '关联本机 CODEX_HOME 目录' },
            ]}
            onChange={setImportKind}
          />
          {importKind === 'authJson' ? (
            <div className="cl-field">
              <label className="cl-field-label">粘贴来自其他设备的 ~/.codex/auth.json</label>
              <textarea
                rows={4}
                className="cl-textarea cl-tv-mono"
                placeholder='{"auth_mode":"chatgpt","tokens":{"access_token":"...","refresh_token":"..."}}'
                value={authJson}
                onChange={(e) => setAuthJson(e.target.value)}
              />
              <span className="cl-field-hint">将校验 JSON 结构并以 0600 原子写入新沙箱（自动保留 .bak 备份）。</span>
            </div>
          ) : (
            <div className="cl-field">
              <label className="cl-field-label">本机已有 CODEX_HOME 目录路径</label>
              <input
                type="text"
                className="cl-input"
                placeholder="/home/user/.codex-account2"
                value={codexHome}
                onChange={(e) => setCodexHome(e.target.value)}
              />
              <span className="cl-field-hint">仅建立关联不复制文件；从号池删除时绝不会删除你的外部目录。</span>
            </div>
          )}
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="cl-btn cl-btn-primary"
              disabled={busy}
              onClick={() => void submit(importKind === 'authJson' ? 'importAuthJson' : 'linkDir')}
            >
              {busy ? '正在导入…' : importKind === 'authJson' ? '导入凭据并校验' : '关联该目录'}
            </button>
          </div>
        </>
      ) : null}

      {localErr ? <div className="cl-banner cl-banner-error">{localErr}</div> : null}
    </div>
  )
}

function AccountCard({
  item,
  index,
  total,
  lowThreshold,
  busyAction,
  login,
  onMove,
}: {
  readonly item: PoolAccountView
  readonly index: number
  readonly total: number
  readonly lowThreshold: number
  readonly busyAction: string | null
  readonly login: LoginSessionView | undefined
  readonly onMove: (fromIdx: number, delta: number) => void
}): React.ReactElement {
  const [editing, setEditing] = useState(false)
  const [aliasDraft, setAliasDraft] = useState(item.alias)
  const [proxyDraft, setProxyDraft] = useState(item.proxyUrl)
  const [confirmRemove, setConfirmRemove] = useState(false)

  const { account, quota } = item
  const now = Date.now()
  const cooling = item.cooldownUntilMs !== null && item.cooldownUntilMs > now
  const fiveLow = quota.fiveHours !== null && quota.fiveHours.remainingPercent <= lowThreshold
  const weekLow = quota.weekly !== null && quota.weekly.remainingPercent <= lowThreshold
  const planBadge = account.planType
    ? account.planType.toUpperCase()
    : account.type === 'apiKey'
      ? 'API KEY'
      : '未登录'

  const dotCls = !item.enabled
    ? 'cl-dot-warn'
    : item.tosQuarantined || (!account.authenticated && item.authRequired)
      ? 'cl-dot-error'
      : cooling || quota.rateLimitReached || fiveLow || weekLow
        ? 'cl-dot-warn'
        : account.authenticated
          ? 'cl-dot-ready'
          : 'cl-dot-error'

  const refreshingThis = busyAction === `quota:${item.id}` || busyAction === 'quota'
  const loggingInThis = busyAction === `login:${item.id}`

  return (
    <div
      className={`cl-card${item.isActive ? ' cl-card-active' : ''}${!item.enabled ? ' cl-card-disabled' : ''}`}
      data-account-id={item.id}
    >
      {/* Card Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
          <span className="cl-pill cl-pill-neutral">#{index + 1}</span>
          {total > 1 ? (
            <span style={{ display: 'inline-flex', gap: 2 }}>
              <button
                type="button"
                className="cl-mini-btn"
                title="上移优先级"
                disabled={index === 0 || busyAction === 'reorder'}
                onClick={() => onMove(index, -1)}
              >
                ↑
              </button>
              <button
                type="button"
                className="cl-mini-btn"
                title="下移优先级"
                disabled={index === total - 1 || busyAction === 'reorder'}
                onClick={() => onMove(index, 1)}
              >
                ↓
              </button>
            </span>
          ) : null}
          <span className={`cl-badge-dot ${dotCls}`} />
          <strong style={{ fontSize: 13.5 }}>{item.alias}</strong>
          <span className="cl-row-desc">
            {account.authenticated
              ? (account.emailMasked ?? (account.type === 'apiKey' ? 'OpenAI API Key' : 'ChatGPT'))
              : '尚未登录'}
          </span>
          <span className="cl-pill cl-pill-violet">{planBadge}</span>
          <span className="cl-pill cl-pill-neutral">
            {item.isPrimary ? '主账号' : item.managedSandbox ? '隔离沙箱' : '外部目录'}
          </span>
          {item.proxyUrl ? <span className="cl-pill cl-pill-blue">独立代理</span> : null}
          {!item.enabled ? <span className="cl-pill cl-pill-neutral">已停用</span> : null}
        </div>

        {/* Status pills & Actions */}
        <div className="cl-account-actions">
          {item.isActive ? (
            <span className="cl-pill cl-pill-green">⚡ 当前使用</span>
          ) : (
            <>
              {item.isPredictedNext ? <span className="cl-pill cl-pill-blue">下轮预计</span> : null}
              {item.enabled && !item.tosQuarantined ? (
                <button
                  type="button"
                  className="cl-btn cl-btn-sm"
                  disabled={busyAction !== null}
                  onClick={() => void codexStore.setActiveAccount(item.id)}
                >
                  设为当前
                </button>
              ) : null}
            </>
          )}

          <button
            type="button"
            className="cl-btn cl-btn-sm"
            disabled={refreshingThis}
            onClick={() => void codexStore.refreshQuota(item.id)}
          >
            <RefreshIcon size={11} spinning={refreshingThis} />
            刷新
          </button>

          <button
            type="button"
            className="cl-btn cl-btn-sm"
            disabled={loggingInThis}
            onClick={() => void codexStore.startAccountLogin({ accountId: item.id, mode: 'device' })}
          >
            {account.authenticated ? '重登' : '设备码登录'}
          </button>

          <button
            type="button"
            className="cl-btn cl-btn-sm"
            onClick={() => {
              setAliasDraft(item.alias)
              setProxyDraft(item.proxyUrl)
              setEditing((v) => !v)
            }}
          >
            {editing ? '取消编辑' : '代理 / 别名'}
          </button>

          {cooling || item.tosQuarantined || quota.rateLimitReached ? (
            <button
              type="button"
              className="cl-btn cl-btn-sm"
              onClick={() => void codexStore.clearCooldown(item.id)}
            >
              清除冷却
            </button>
          ) : null}

          <button
            type="button"
            className="cl-btn cl-btn-sm"
            onClick={() => void codexStore.updateAccount(item.id, { enabled: !item.enabled })}
          >
            {item.enabled ? '停用' : '启用'}
          </button>

          {!item.isPrimary ? (
            confirmRemove ? (
              <span style={{ display: 'inline-flex', gap: 4 }}>
                <button
                  type="button"
                  className="cl-btn cl-btn-sm cl-btn-danger"
                  onClick={() => {
                    setConfirmRemove(false)
                    void codexStore.removeAccount(item.id)
                  }}
                >
                  确认删除
                </button>
                <button
                  type="button"
                  className="cl-btn cl-btn-sm"
                  onClick={() => setConfirmRemove(false)}
                >
                  取消
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="cl-btn cl-btn-sm cl-btn-danger"
                onClick={() => setConfirmRemove(true)}
              >
                删除
              </button>
            )
          ) : null}
        </div>
      </div>

      {/* Inline Alias & Per-Account Proxy Editor */}
      {editing ? (
        <div className="cl-quota-well" style={{ gap: 10 }}>
          <div className="cl-grid-2">
            <div className="cl-field">
              <label className="cl-field-label">账号别名</label>
              <input
                type="text"
                className="cl-input"
                value={aliasDraft}
                onChange={(e) => setAliasDraft(e.target.value)}
              />
            </div>
            <div className="cl-field">
              <label className="cl-field-label">独立代理 URL（留空回退全局代理）</label>
              <input
                type="text"
                className="cl-input"
                placeholder="http://127.0.0.1:7890"
                value={proxyDraft}
                onChange={(e) => setProxyDraft(e.target.value)}
              />
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            {account.authenticated ? (
              <button
                type="button"
                className="cl-btn cl-btn-sm cl-btn-danger"
                onClick={() => void codexStore.logoutAccount(item.id)}
              >
                退出此账号登录
              </button>
            ) : (
              <span />
            )}
            <div style={{ display: 'flex', gap: 6 }}>
              <button type="button" className="cl-btn cl-btn-sm" onClick={() => setEditing(false)}>
                取消
              </button>
              <button
                type="button"
                className="cl-btn cl-btn-primary cl-btn-sm"
                onClick={async () => {
                  const ok = await codexStore.updateAccount(item.id, {
                    alias: aliasDraft.trim() || item.alias,
                    proxyUrl: proxyDraft.trim(),
                  })
                  if (ok) setEditing(false)
                }}
              >
                保存修改
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Live Device Code / OAuth Progress */}
      {login ? <LiveLoginBox login={login} /> : null}

      {/* Cooldown / Quarantine Banners */}
      {item.tosQuarantined ? (
        <div className="cl-banner cl-banner-error">
          [风控熔断隔离] {item.cooldownReason ?? '检测到账号风控/封禁，已停止向该账号路由并阻止自动连坐切号。'}
        </div>
      ) : cooling ? (
        <div className="cl-banner cl-banner-warn">
          冷却中（剩余 {formatRemainingDuration(item.cooldownUntilMs)}）：{item.cooldownReason ?? '已触发限流冷却'}
        </div>
      ) : null}

      {/* Quota Bars (ChatGPT subscription or API Key info) */}
      {account.type === 'apiKey' ? (
        <div className="cl-quota-well" style={{ gap: 4 }}>
          <div style={{ fontWeight: 600, fontSize: 12.5 }}>OpenAI API Key 凭证</div>
          <div className="cl-row-desc">按量计费模式，无 5 小时 / 每周 ChatGPT 订阅窗口限额，适合作为兜底备用池。</div>
        </div>
      ) : (
        <div className="cl-quota-well">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 2 }}>
            <span style={{ fontWeight: 600, fontSize: 12.5 }}>Codex 订阅配额</span>
            <span className="cl-row-desc">
              {formatClock(quota.fetchedAtMs)}
              {quota.source === 'push' ? ' · 实时推送' : ''}
            </span>
          </div>
          <QuotaBar
            label="5 小时额度"
            remainingPercent={quota.fiveHours?.remainingPercent ?? null}
            resetText={formatResetCountdown(quota.fiveHours?.resetsAtSec ?? null)}
            threshold={lowThreshold}
          />
          <QuotaBar
            label="每周额度"
            remainingPercent={quota.weekly?.remainingPercent ?? null}
            resetText={formatResetCountdown(quota.weekly?.resetsAtSec ?? null)}
            threshold={lowThreshold}
          />
          {quota.credits?.hasCredits ? (
            <div className="cl-row-desc">
              附加 Credits：{quota.credits.unlimited ? '无限制' : (quota.credits.balance ?? '可用')}
            </div>
          ) : null}
        </div>
      )}

      {quota.error && account.type !== 'apiKey' ? (
        <div className="cl-banner cl-banner-warn">{quota.error}</div>
      ) : null}

      {/* Footer metadata */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <div className="cl-row-desc" style={{ wordBreak: 'break-all' }}>
          目录：<code>{item.codexHome}</code>
          {item.runtime.running && item.runtime.pid ? ` · PID ${item.runtime.pid}` : ''}
        </div>
        <div className="cl-row-desc">
          累计调用 {item.stats.requests} 次{item.stats.failures > 0 ? ` · 失败 ${item.stats.failures} 次` : ''}
        </div>
      </div>
    </div>
  )
}

export function AccountQuotaTab({
  status,
  busyAction,
}: {
  readonly status: StatusPayload
  readonly busyAction: string | null
}): React.ReactElement {
  const { config, pool, activeLogins } = status
  const [showAdd, setShowAdd] = useState(false)
  const refreshingAll = busyAction === 'quota'
  const anyCooling = pool.accounts.some(
    (a) => a.tosQuarantined || (a.cooldownUntilMs !== null && a.cooldownUntilMs > Date.now()) || a.quota.rateLimitReached,
  )

  const loginByAccount = new Map(activeLogins.map((l) => [l.accountId, l]))

  const moveAccount = (fromIdx: number, delta: number) => {
    const toIdx = fromIdx + delta
    if (toIdx < 0 || toIdx >= pool.accounts.length) return
    const nextOrder = pool.accounts.map((a) => a.id)
    const [moved] = nextOrder.splice(fromIdx, 1)
    if (!moved) return
    nextOrder.splice(toIdx, 0, moved)
    void codexStore.reorderAccounts(nextOrder)
  }

  return (
    <>
      {/* Top Toolbar */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="cl-btn cl-btn-primary"
            onClick={() => setShowAdd((v) => !v)}
          >
            {showAdd ? '收起添加面板' : '＋ 添加账号 / 密钥'}
          </button>
          <button
            type="button"
            className="cl-btn"
            disabled={refreshingAll}
            onClick={() => void codexStore.refreshQuota()}
          >
            <RefreshIcon size={13} spinning={refreshingAll} />
            {refreshingAll ? '刷新中…' : pool.totalCount > 1 ? '刷新全部额度' : '刷新额度'}
          </button>
          {anyCooling ? (
            <button
              type="button"
              className="cl-btn"
              onClick={() => void codexStore.clearCooldown()}
            >
              清除全部冷却
            </button>
          ) : null}
        </div>
        <span className="cl-row-desc">
          号池：{pool.healthyCount} 健康 / {pool.enabledCount} 启用 / 共 {pool.totalCount} 个
        </span>
      </div>

      {/* Add Account 3-Tab Onboarding Card */}
      {showAdd ? (
        <AddAccountPanel
          busy={busyAction === 'add-account'}
          onDone={() => setShowAdd(false)}
        />
      ) : null}

      {/* Recent Failover Notice */}
      {pool.lastFailover ? (
        <div className="cl-banner cl-banner-info">
          最近一次自动切号（{formatClock(pool.lastFailover.atMs)}）：
          <code>{pool.lastFailover.fromAccountId}</code> → <code>{pool.lastFailover.toAccountId}</code>（{pool.lastFailover.reason}）
        </div>
      ) : null}

      {/* Account Pool Cards */}
      {pool.accounts.map((item, idx) => (
        <AccountCard
          key={item.id}
          item={item}
          index={idx}
          total={pool.accounts.length}
          lowThreshold={config.lowQuotaThreshold}
          busyAction={busyAction}
          login={loginByAccount.get(item.id)}
          onMove={moveAccount}
        />
      ))}

      {/* Multi-Account Scheduling & Failover Policy */}
      <div className="cl-card">
        <div className="cl-card-title">多账号调度与自动切号</div>

        <SettingRow
          label="号池调度策略"
          desc="手动顺次 = 优先当前账号并按卡片顺序顺次切换；高额度优先 = 自动挑选剩余额度最高账号；快重置优先 = 优先消耗即将重置的 5h 窗口；均衡轮询 = 按最近最少使用轮换。"
          control={
            <Segmented
              value={config.poolPolicy}
              options={POLICY_OPTIONS}
              onChange={(v) => void codexStore.updateConfig({ poolPolicy: v })}
            />
          }
        />

        <SettingRow
          label="限流 / 失效自动切号"
          desc="回合开始前若命中限流或登录失效，自动冷却当前账号并携带上下文无缝切至下一可用账号重试；遇风控/封禁 (TOS) 将立即熔断停止切号防连坐。"
          control={
            <OnOffToggle
              value={config.autoFailover}
              onChange={(v) => void codexStore.updateConfig({ autoFailover: v })}
            />
          }
        />

        <SettingRow
          label="低额度提前切号阈值 (%)"
          desc="设为 0 表示仅在限流时切换；若设为 10%，当 5h 或周剩余额度 ≤ 10% 且号池有更充裕备用号时提前切换。"
          control={
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <input
                type="number"
                min={0}
                max={50}
                className="cl-input"
                style={{ width: 72 }}
                value={config.autoSwitchBelowPercent}
                onChange={(e) => {
                  const n = Number(e.target.value)
                  if (Number.isFinite(n)) {
                    void codexStore.updateConfig({
                      autoSwitchBelowPercent: Math.max(0, Math.min(50, Math.round(n))),
                    })
                  }
                }}
              />
              <span className="cl-row-desc">%</span>
            </div>
          }
        />

        <SettingRow
          label="API Key 账号调度顺序"
          desc="决定按量计费的 OpenAI API Key 账号是仅在 ChatGPT 订阅号耗尽后兜底，还是与订阅号按顺序混排。"
          control={
            <Segmented
              value={config.apiKeyFallback}
              options={API_FALLBACK_OPTIONS}
              onChange={(v) => void codexStore.updateConfig({ apiKeyFallback: v })}
            />
          }
        />
      </div>

      {/* Polling & Alert settings */}
      <div className="cl-card">
        <div className="cl-card-title">配额刷新与预警</div>
        <SettingRow
          label="后台定时刷新额度"
          desc="定时自动拉取所有启用账号的 5 小时与周额度（活跃对话账号自动避让）；回合结束也会实时接收推送更新。"
          control={
            <Segmented
              value={String(config.quotaPollIntervalMs)}
              options={POLL_OPTIONS}
              onChange={(v) => void codexStore.updateConfig({ quotaPollIntervalMs: Number(v) })}
            />
          }
        />
        <SettingRow
          label="低额度预警阈值 (%)"
          desc="任一窗口剩余额度低于或等于此比例时，顶栏徽标与配额条切换为预警提醒。"
          control={
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <input
                type="number"
                min={0}
                max={90}
                className="cl-input"
                style={{ width: 72 }}
                value={config.lowQuotaThreshold}
                onChange={(e) => {
                  const n = Number(e.target.value)
                  if (Number.isFinite(n)) {
                    void codexStore.updateConfig({
                      lowQuotaThreshold: Math.max(0, Math.min(90, Math.round(n))),
                    })
                  }
                }}
              />
              <span className="cl-row-desc">%</span>
            </div>
          }
        />
      </div>
    </>
  )
}
