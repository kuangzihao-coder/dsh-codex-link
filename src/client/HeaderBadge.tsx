/**
 * Top session header badge (`conversation.session.header.actions`) + portal modal console.
 * Displays active account alias, multi-account pool count, and live 5h/weekly quota.
 * @module dsh-codex-link/client/HeaderBadge
 */

import React, { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { codexStore, useCodexStatus } from './api.ts'
import { ConsoleView } from './ConsoleView.tsx'
import { CodexLogo } from './icons.tsx'

function ConsoleModal({ onClose }: { readonly onClose: () => void }): React.ReactElement | null {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  if (typeof document === 'undefined' || !document.body) return null
  return createPortal(
    <div
      className="cl-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Codex 控制台"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="cl-modal-panel">
        <div className="cl-modal-body">
          <ConsoleView onClose={onClose} />
        </div>
      </div>
    </div>,
    document.body,
  )
}

export function CodexHeaderBadge(): React.ReactElement | null {
  const { status } = useCodexStatus()
  const hostIdRef = useRef<string | null>(null)
  if (hostIdRef.current === null) {
    hostIdRef.current = `cl-host-${Math.random().toString(36).slice(2, 9)}`
  }
  const hostId = hostIdRef.current

  const [isPrimary, setIsPrimary] = useState<boolean>(() => codexStore.isPrimaryHost(hostId))
  const [modalOpen, setModalOpen] = useState<boolean>(() => codexStore.isModalOpen)

  useEffect(() => codexStore.registerModalHost(hostId, setIsPrimary), [hostId])
  useEffect(() => codexStore.subscribeModal(() => setModalOpen(codexStore.isModalOpen)), [])

  if (status && !status.config.showHeaderBadge) {
    return isPrimary && modalOpen ? <ConsoleModal onClose={() => codexStore.setModalOpen(false)} /> : null
  }

  const health = status?.health ?? 'warn'
  const dotCls =
    health === 'ready' ? 'cl-dot-ready' : health === 'warn' ? 'cl-dot-warn' : 'cl-dot-error'

  const pool = status?.pool
  const activePoolAcc = pool?.accounts.find((a) => a.id === pool.activeAccountId)
  const multiPool = (pool?.totalCount ?? 1) > 1
  const poolLabel = multiPool
    ? `${activePoolAcc?.alias ?? '主账号'} (${pool!.enabledCount}/${pool!.totalCount})`
    : null

  const q5 = status?.quota.fiveHours?.remainingPercent
  const qw = status?.quota.weekly?.remainingPercent
  const showQuota = status?.config.showHeaderQuota !== false && (q5 !== undefined || qw !== undefined)
  const quotaText = showQuota
    ? [q5 !== undefined ? `5h ${q5}%` : null, qw !== undefined ? `周 ${qw}%` : null].filter(Boolean).join(' · ')
    : null

  const tooltip = status
    ? `Codex${poolLabel ? ` · ${poolLabel}` : ''} (${status.account.planType ?? status.account.type})${quotaText ? ` · ${quotaText}` : ''}${status.healthReason ? ` · ${status.healthReason}` : ''} — 点击打开控制台`
    : 'Codex — 点击打开控制台'

  return (
    <>
      <button
        type="button"
        className="cl-badge-btn"
        title={tooltip}
        aria-label="打开 Codex 控制台"
        onClick={() => codexStore.setModalOpen(true)}
      >
        <CodexLogo size={15} />
        <span className={`cl-badge-dot ${dotCls}`} />
        <span>Codex</span>
        {poolLabel ? <span className="cl-badge-alias">· {poolLabel}</span> : null}
        {quotaText ? (
          <>
            <span className="cl-badge-sep">|</span>
            <span className="cl-badge-quota">{quotaText}</span>
          </>
        ) : null}
      </button>
      {isPrimary && modalOpen ? <ConsoleModal onClose={() => codexStore.setModalOpen(false)} /> : null}
    </>
  )
}
