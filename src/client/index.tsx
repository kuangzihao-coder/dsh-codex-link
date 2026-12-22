/**
 * Browser entry point for `dsh-codex-link`.
 * Mounts:
 *   - `conversation.session.header.actions` (live Codex quota badge + modal console)
 *   - `settings.section` + `settings.section.icon` (Settings -> Codex 4-tab console)
 *   - `tool.call.toolview` (rich Antigravity-style cards for `codex_tool`)
 * Does NOT hijack composer slots, keeping DSH's native `/model` workflow completely clean.
 * @module dsh-codex-link/client
 */

import React from 'react'
import {
  HEADER_BADGE_SLOT_ID,
  PLUGIN_NAME,
  SETTINGS_SECTION_ID,
  TOOL_NAME,
  TOOL_VIEW_SLOT_ID,
} from '../common/constants.ts'
import { ConsoleView } from './ConsoleView.tsx'
import { CodexHeaderBadge } from './HeaderBadge.tsx'
import { CodexLogo } from './icons.tsx'
import { CODEX_LINK_STYLES } from './styles.ts'
import { CodexToolView } from './ToolView.tsx'

interface ClientContext {
  effect(run: () => () => void, label?: string): void
  slots: {
    inject(name: string, add: () => unknown): void
    register(
      options: {
        name: string
        id?: string
        key?: string
        order?: number
        label?: string
        inject?: (sessionId?: string) => unknown
      },
      component: unknown,
    ): unknown
  }
}

export const name = PLUGIN_NAME
export const inject = ['slots']

function installStyles(): () => void {
  if (typeof document === 'undefined') return () => {}
  const tag = document.createElement('style')
  tag.dataset.plugin = PLUGIN_NAME
  tag.textContent = CODEX_LINK_STYLES
  ;(document.head ?? document.documentElement)?.appendChild(tag)
  return () => {
    tag.remove()
  }
}

function SettingsSection(): React.ReactElement {
  return <ConsoleView />
}

function SettingsNavIcon({ size = 16 }: { readonly size?: number }): React.ReactElement {
  return <CodexLogo size={size} />
}

export function apply(ctx: ClientContext): void {
  ctx.effect(installStyles, 'codex-link: styles')

  // 1. Top session header badge + popup 4-tab console
  ctx.slots.inject('conversation.session.header.actions', () =>
    ctx.slots.register(
      {
        name: 'conversation.session.header.actions',
        id: HEADER_BADGE_SLOT_ID,
        order: 12,
        label: 'Codex',
        inject: (sessionId) => ({ sessionId }),
      },
      CodexHeaderBadge,
    ),
  )

  // 2. Settings dialog section + navigation icon (sits cleanly beside Antigravity)
  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: SETTINGS_SECTION_ID,
        order: 22,
        label: 'Codex',
      },
      SettingsSection,
    ),
  )
  ctx.slots.inject('settings.section.icon', () =>
    ctx.slots.register(
      {
        name: 'settings.section.icon',
        id: SETTINGS_SECTION_ID,
      },
      SettingsNavIcon,
    ),
  )

  // 3. Custom rich tool card view for `codex_tool`
  ctx.slots.inject('tool.call.toolview', () =>
    ctx.slots.register(
      {
        name: 'tool.call.toolview',
        key: TOOL_NAME,
        id: TOOL_VIEW_SLOT_ID,
        label: 'Codex tool',
      },
      CodexToolView,
    ),
  )
}
