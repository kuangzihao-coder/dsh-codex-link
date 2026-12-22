/**
 * Tab 2: Models & Context Handoff ("模型与上下文").
 * Provides Antigravity-style model whitelist chips, default reasoning effort,
 * and full live-configurable cross-model context handoff parameters.
 * @module dsh-codex-link/client/sections/ModelsContextTab
 */

import React, { useEffect, useState } from 'react'
import { estimatedWindow, formatWindow, windowOverride } from '../../common/context.ts'
import { DEFAULT_HANDOFF_CONFIG } from '../../common/types.ts'
import type { HandoffConfig, StatusPayload, TrimMethod } from '../../common/types.ts'
import { codexStore } from '../api.ts'
import { RefreshIcon } from '../icons.tsx'
import { OnOffToggle, Segmented, SettingRow } from '../ui.tsx'

const EFFORT_OPTIONS = [
  { value: 'auto', label: 'auto' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
  { value: 'xhigh', label: 'xhigh' },
  { value: 'max', label: 'max' },
] as const

const TRIM_OPTIONS: readonly { value: TrimMethod; label: string }[] = [
  { value: 'head', label: '保留开头' },
  { value: 'tail', label: '保留结尾' },
  { value: 'both', label: '保留首尾' },
]

export function ModelsContextTab({
  status,
  busyAction,
}: {
  readonly status: StatusPayload
  readonly busyAction: string | null
}): React.ReactElement {
  const { models, config } = status
  const [handoffDraft, setHandoffDraft] = useState<HandoffConfig>(config.handoff)
  const [savedNotice, setSavedNotice] = useState<string | null>(null)

  useEffect(() => {
    setHandoffDraft(config.handoff)
  }, [config.handoff])

  const selectedSet = new Set(config.selectedModels)
  const selectedCount = selectedSet.size === 0 ? models.length : models.filter((m) => selectedSet.has(m.id)).length
  const refreshingModels = busyAction === 'models'

  const toggleModel = (modelId: string) => {
    const next = new Set(config.selectedModels)
    if (next.size === 0) {
      // Switching from "all" to explicit whitelist: select all except clicked one
      for (const m of models) {
        if (m.id !== modelId) next.add(m.id)
      }
    } else if (next.has(modelId)) {
      next.delete(modelId)
    } else {
      next.add(modelId)
    }
    const arr = next.size >= models.length ? [] : [...next]
    void codexStore.updateConfig({ selectedModels: arr })
  }

  const saveHandoff = async (next: HandoffConfig) => {
    const ok = await codexStore.updateConfig({ handoff: next })
    if (ok) {
      setSavedNotice('已保存到服务端，下次切换模型立即生效')
      setTimeout(() => setSavedNotice(null), 3000)
    }
  }

  return (
    <>
      {/* Model catalog & whitelist */}
      <div className="cl-card">
        <div className="cl-card-title cl-model-title">
          <span>
            模型目录与可见性<span style={{ whiteSpace: 'nowrap' }}>（已选 {selectedCount} / {models.length}）</span>
          </span>
          <div style={{ display: 'flex', gap: 6 }}>
            {config.selectedModels.length > 0 ? (
              <button
                type="button"
                className="cl-btn"
                onClick={() => void codexStore.updateConfig({ selectedModels: [] })}
              >
                全选
              </button>
            ) : null}
            <button
              type="button"
              className="cl-btn"
              disabled={refreshingModels}
              onClick={() => void codexStore.refreshModels()}
            >
              <RefreshIcon size={13} spinning={refreshingModels} />
              刷新目录
            </button>
          </div>
        </div>

        <SettingRow
          label="上下文窗口"
          desc="扩展模式按账号和模型请求 Codex 上限。没有更大窗口时沿用默认设置。新建或重新加载线程时生效。"
          control={
            <Segmented
              value={config.contextWindowMode}
              disabled={busyAction === 'config'}
              options={[
                { value: 'default', label: '默认' },
                { value: 'extended', label: '扩展' },
              ]}
              onChange={(contextWindowMode) => void codexStore.updateConfig({ contextWindowMode })}
            />
          }
        />

        {models.length === 0 ? (
          <span className="cl-row-desc">暂无模型目录，请点击「刷新目录」从本地 Codex 拉取。</span>
        ) : (
          <div className="cl-windows">
            <table aria-label="模型可见性与上下文窗口（Token）">
              <thead>
                <tr>
                  <th scope="col">模型 · 可见性</th>
                  <th scope="col">API 上限</th>
                  <th scope="col">Codex 上限</th>
                  <th scope="col">默认窗口</th>
                  <th scope="col">预计有效</th>
                  <th scope="col">最近回报</th>
                </tr>
              </thead>
              <tbody>
                {models.map((m) => {
                  const active = selectedSet.size === 0 || selectedSet.has(m.id)
                  const override = windowOverride(m, config.contextWindowMode)
                  const estimate = estimatedWindow(m, config.contextWindowMode)
                  return (
                    <tr key={m.id}>
                      <th scope="row">
                        <button
                          className={`cl-chip${active ? ' cl-chip-on' : ''}`}
                          type="button"
                          aria-pressed={active}
                          disabled={busyAction === 'config'}
                          title={m.description || m.id}
                          onClick={() => toggleModel(m.id)}
                        >
                          {m.displayName}
                        </button>
                      </th>
                      <td data-label="API 上限">{formatWindow(m.officialContextWindow)}</td>
                      <td data-label="Codex 上限" className={override ? 'cl-window-target' : ''}>
                        {formatWindow(m.maxContextWindow)}
                      </td>
                      <td data-label="默认窗口" className={override ? '' : 'cl-window-target'}>
                        {formatWindow(m.contextWindow)}
                      </td>
                      <td data-label="预计有效" title={estimate ? `${formatWindow(override ?? m.contextWindow)} × ${m.effectiveContextWindowPercent}%` : undefined}>
                        {formatWindow(estimate)}
                      </td>
                      <td data-label="最近回报">{formatWindow(m.observedContextWindow)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
        <div className="cl-row-desc">
          加粗数字表示所选窗口。预计有效值按 Codex 可用比例计算，最近回报取自当前账号和设置下的会话。— 表示暂无数据，API 上限仅供参考。
        </div>
        <div className="cl-row-desc">
          点击模型名切换 DSH 原生 <code>/model</code> 菜单中的可见性。全不选或全选均显示全部模型。
        </div>
      </div>

      {/* Default reasoning effort */}
      <div className="cl-card">
        <div className="cl-card-title">推理强度</div>
        <SettingRow
          label="默认推理强度"
          desc="auto = 遵循每个模型自身默认档位；选定后作为新建会话的默认推理档，仍可在对话内随时切换。"
          control={
            <Segmented
              value={EFFORT_OPTIONS.some((o) => o.value === config.defaultEffort) ? config.defaultEffort : 'auto'}
              options={EFFORT_OPTIONS}
              onChange={(v) => void codexStore.updateConfig({ defaultEffort: v })}
            />
          }
        />
      </div>

      {/* Cross-model context handoff */}
      <div className="cl-card">
        <div className="cl-card-title">
          <span>跨模型上下文继承（原生 /model 切换自动生效）</span>
        </div>
        <div className="cl-row-desc" style={{ marginTop: -4 }}>
          当你在已有会话中通过原生 <code>/model</code> 从 DeepSeek / Antigravity 切换到 Codex 时，自动按以下参数衔接历史对话；切回曾用过 Codex 的会话时优先恢复原生线程并只补充离开期间的增量对话。
        </div>

        <SettingRow
          label="启用历史上下文继承"
          desc="首次把旧会话切换到 Codex 时，将近期已完成问答摘录随新消息带给 Codex。"
          control={
            <OnOffToggle
              value={handoffDraft.enabled}
              onChange={(v) => {
                const next = { ...handoffDraft, enabled: v }
                setHandoffDraft(next)
                void saveHandoff(next)
              }}
            />
          }
        />
        <SettingRow
          label="优先恢复原生 Codex 会话"
          desc="切回已使用过 Codex 的会话时优先调用 thread/resume 接续原线程，仅补发离开期间的增量轮次。"
          control={
            <OnOffToggle
              value={handoffDraft.preferNativeResume}
              onChange={(v) => {
                const next = { ...handoffDraft, preferNativeResume: v }
                setHandoffDraft(next)
                void saveHandoff(next)
              }}
            />
          }
        />
        <SettingRow
          label="恢复失败时回退历史摘录"
          desc="若原 Codex 线程已过期或不可恢复，自动降级为携带近期对话摘录。"
          control={
            <OnOffToggle
              value={handoffDraft.fallbackToExcerpt}
              onChange={(v) => {
                const next = { ...handoffDraft, fallbackToExcerpt: v }
                setHandoffDraft(next)
                void saveHandoff(next)
              }}
            />
          }
        />

        <div className="cl-row">
          <div className="cl-row-text">
            <div className="cl-row-label">摘录包含内容</div>
          </div>
          <div style={{ display: 'flex', gap: 14, fontSize: 12.5 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={handoffDraft.includeUser}
                onChange={(e) => setHandoffDraft({ ...handoffDraft, includeUser: e.target.checked })}
              />
              用户提问
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={handoffDraft.includeAssistant}
                onChange={(e) => setHandoffDraft({ ...handoffDraft, includeAssistant: e.target.checked })}
              />
              助手回复
            </label>
          </div>
        </div>

        <div className="cl-grid-2" style={{ paddingTop: 6 }}>
          <label className="cl-field">
            <span className="cl-field-label">最近对话轮数</span>
            <input
              type="number"
              min={1}
              max={500}
              className="cl-input"
              value={handoffDraft.maxTurns}
              onChange={(e) => setHandoffDraft({ ...handoffDraft, maxTurns: Number(e.target.value) })}
            />
            <span className="cl-field-hint">范围 1 ~ 500 轮</span>
          </label>
          <label className="cl-field">
            <span className="cl-field-label">历史总字符上限</span>
            <input
              type="number"
              min={256}
              max={200000}
              className="cl-input"
              value={handoffDraft.maxChars}
              onChange={(e) => setHandoffDraft({ ...handoffDraft, maxChars: Number(e.target.value) })}
            />
            <span className="cl-field-hint">范围 256 ~ 200,000 字符</span>
          </label>
          <label className="cl-field">
            <span className="cl-field-label">单轮提问字符上限</span>
            <input
              type="number"
              min={64}
              max={100000}
              className="cl-input"
              value={handoffDraft.maxUserChars}
              onChange={(e) => setHandoffDraft({ ...handoffDraft, maxUserChars: Number(e.target.value) })}
            />
            <span className="cl-field-hint">范围 64 ~ 100,000 字符</span>
          </label>
          <label className="cl-field">
            <span className="cl-field-label">单轮回复字符上限</span>
            <input
              type="number"
              min={64}
              max={100000}
              className="cl-input"
              value={handoffDraft.maxAssistantChars}
              onChange={(e) => setHandoffDraft({ ...handoffDraft, maxAssistantChars: Number(e.target.value) })}
            />
            <span className="cl-field-hint">范围 64 ~ 100,000 字符</span>
          </label>
        </div>

        <SettingRow
          label="超长文本截断方式"
          desc="单条历史超出上限时的裁剪策略。"
          control={
            <Segmented
              value={handoffDraft.trim}
              options={TRIM_OPTIONS}
              onChange={(v) => setHandoffDraft({ ...handoffDraft, trim: v })}
            />
          }
        />

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingTop: 4 }}>
          <button
            type="button"
            className="cl-btn cl-btn-primary"
            disabled={busyAction === 'config'}
            onClick={() => void saveHandoff(handoffDraft)}
          >
            保存上下文参数
          </button>
          <button
            type="button"
            className="cl-btn"
            disabled={busyAction === 'config'}
            onClick={() => {
              const reset = { ...DEFAULT_HANDOFF_CONFIG }
              setHandoffDraft(reset)
              void saveHandoff(reset)
            }}
          >
            恢复默认
          </button>
          {savedNotice ? <span className="cl-pill cl-pill-green">{savedNotice}</span> : null}
        </div>
      </div>
    </>
  )
}
