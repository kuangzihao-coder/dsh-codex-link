/**
 * Shared 4-tab Codex Link Console mounted in both Settings and the Header Badge modal.
 * @module dsh-codex-link/client/ConsoleView
 */

import React, { useState } from 'react'
import { codexStore, useCodexStatus } from './api.ts'
import { CloseIcon, CodexLogo, RefreshIcon } from './icons.tsx'
import { AccountQuotaTab } from './sections/AccountQuotaTab.tsx'
import { FeaturesUiTab } from './sections/FeaturesUiTab.tsx'
import { ModelsContextTab } from './sections/ModelsContextTab.tsx'
import { RuntimeEcoTab } from './sections/RuntimeEcoTab.tsx'

type TabId = 'account' | 'models' | 'features' | 'runtime'

export function ConsoleView({
  onClose,
}: {
  readonly onClose?: () => void
}): React.ReactElement {
  const { status, loading, busyAction, error } = useCodexStatus()
  const [tab, setTab] = useState<TabId>('account')

  const health = status?.health ?? 'warn'
  const healthLabel =
    health === 'ready' ? '● 就绪' : health === 'warn' ? '● 预警' : '● 异常'
  const healthCls =
    health === 'ready' ? 'cl-pill-green' : health === 'warn' ? 'cl-pill-amber' : 'cl-pill-red'

  const totalModels = status?.models.length ?? 0
  const selectedModelsCount =
    !status || status.config.selectedModels.length === 0
      ? totalModels
      : status.models.filter((m) => status.config.selectedModels.includes(m.id)).length

  return (
    <div className="cl-console">
      {/* Top brand & health bar */}
      <div className="cl-header-card">
        <div className="cl-header-left">
          <CodexLogo size={20} />
          <span className="cl-brand-name">Codex</span>
          <span className={`cl-pill ${healthCls}`}>{healthLabel}</span>
          {status?.runtime.version ? (
            <span className="cl-version-tag">codex {status.runtime.version}</span>
          ) : null}
          {status?.pluginVersion ? (
            <span className="cl-version-tag">v{status.pluginVersion}</span>
          ) : null}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            className="cl-icon-btn"
            title="刷新全部状态"
            onClick={() => void codexStore.fetchStatus()}
          >
            <RefreshIcon size={14} spinning={loading} />
          </button>
          {onClose ? (
            <button type="button" className="cl-icon-btn" title="关闭" aria-label="关闭控制台" onClick={onClose}>
              <CloseIcon size={16} />
            </button>
          ) : null}
        </div>
      </div>

      {/* 4-tab switcher matching dsh-agy-link */}
      <div className="cl-tabs" role="tablist" aria-label="Codex 控制台页签">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'account'}
          className={`cl-tab-btn${tab === 'account' ? ' cl-tab-active' : ''}`}
          onClick={() => setTab('account')}
        >
          <span>账号与配额</span>
          <span className="cl-tab-count">
            {status?.pool
              ? status.pool.enabledCount === status.pool.totalCount
                ? String(status.pool.totalCount)
                : `${status.pool.enabledCount}/${status.pool.totalCount}`
              : '1'}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'models'}
          className={`cl-tab-btn${tab === 'models' ? ' cl-tab-active' : ''}`}
          onClick={() => setTab('models')}
        >
          <span>模型与上下文</span>
          {totalModels > 0 ? <span className="cl-tab-count">{selectedModelsCount}/{totalModels}</span> : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'features'}
          className={`cl-tab-btn${tab === 'features' ? ' cl-tab-active' : ''}`}
          onClick={() => setTab('features')}
        >
          <span>功能与界面</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'runtime'}
          className={`cl-tab-btn${tab === 'runtime' ? ' cl-tab-active' : ''}`}
          onClick={() => setTab('runtime')}
        >
          <span>运行与生态</span>
        </button>
      </div>

      {error ? <div className="cl-banner cl-banner-error">{error}</div> : null}
      {status?.healthReason && status.health !== 'ready' ? (
        <div className={`cl-banner ${status.health === 'error' ? 'cl-banner-error' : 'cl-banner-warn'}`}>
          {status.healthReason}
        </div>
      ) : null}

      {!status ? (
        <div className="cl-card" style={{ alignItems: 'center', padding: '28px 16px' }}>
          <div className="cl-row-desc">{loading ? '正在连接本机 Codex 服务…' : '未能获取 Codex 状态，请点击右上角重试。'}</div>
        </div>
      ) : tab === 'account' ? (
        <AccountQuotaTab status={status} busyAction={busyAction} />
      ) : tab === 'models' ? (
        <ModelsContextTab status={status} busyAction={busyAction} />
      ) : tab === 'features' ? (
        <FeaturesUiTab status={status} />
      ) : (
        <RuntimeEcoTab status={status} busyAction={busyAction} />
      )}
    </div>
  )
}
