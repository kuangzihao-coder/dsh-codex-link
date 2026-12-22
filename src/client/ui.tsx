/**
 * Reusable UI primitives for the 4-tab Antigravity-style console.
 * @module dsh-codex-link/client/ui
 */

import React from 'react'

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  disabled,
}: {
  readonly value: T
  readonly options: readonly { readonly value: T; readonly label: string }[]
  readonly onChange: (val: T) => void
  readonly disabled?: boolean
}): React.ReactElement {
  return (
    <div className="cl-seg" role="radiogroup">
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          role="radio"
          aria-checked={value === opt.value}
          disabled={disabled}
          className={`cl-seg-btn${value === opt.value ? ' cl-seg-on' : ''}`}
          onClick={() => {
            if (value !== opt.value) onChange(opt.value)
          }}
        >
          {opt.label}
        </button>
      ))}
    </div>
  )
}

export function OnOffToggle({
  value,
  onChange,
  disabled,
}: {
  readonly value: boolean
  readonly onChange: (next: boolean) => void
  readonly disabled?: boolean
}): React.ReactElement {
  return (
    <Segmented
      value={value ? 'on' : 'off'}
      options={[
        { value: 'on', label: '开启' },
        { value: 'off', label: '关闭' },
      ]}
      onChange={(v) => onChange(v === 'on')}
      disabled={disabled}
    />
  )
}

export function SettingRow({
  label,
  desc,
  control,
}: {
  readonly label: string
  readonly desc?: string
  readonly control: React.ReactNode
}): React.ReactElement {
  return (
    <div className="cl-row">
      <div className="cl-row-text">
        <div className="cl-row-label">{label}</div>
        {desc ? <div className="cl-row-desc">{desc}</div> : null}
      </div>
      <div>{control}</div>
    </div>
  )
}

export function QuotaBar({
  label,
  remainingPercent,
  resetText,
  threshold,
}: {
  readonly label: string
  readonly remainingPercent: number | null
  readonly resetText: string
  readonly threshold: number
}): React.ReactElement {
  const pct = remainingPercent === null ? null : Math.max(0, Math.min(100, remainingPercent))
  const tone =
    pct === null ? 'neutral' : pct <= threshold ? 'red' : pct <= 45 ? 'amber' : 'green'
  const barCls =
    tone === 'red' ? 'cl-bar-red' : tone === 'amber' ? 'cl-bar-amber' : 'cl-bar-green'
  const pillCls =
    tone === 'red' ? 'cl-pill-red' : tone === 'amber' ? 'cl-pill-amber' : tone === 'green' ? 'cl-pill-green' : 'cl-pill-neutral'

  return (
    <div className="cl-quota-row">
      <div className="cl-quota-label">{label}</div>
      <div
        className="cl-bar-track"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct ?? 0}
      >
        <div className={`cl-bar-fill ${barCls}`} style={{ width: `${pct ?? 0}%` }} />
      </div>
      <div className={`cl-pct-tag ${pillCls}`}>{pct === null ? '—' : `${pct}%`}</div>
      <div className="cl-reset-text">{pct === null ? '未提供' : `↻ ${resetText}`}</div>
    </div>
  )
}
