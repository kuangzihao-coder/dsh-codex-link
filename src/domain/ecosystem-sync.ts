/**
 * Strict whitelist synchronization of local Codex customizations (`config.toml`,
 * user `skills/`, and `plugins/` metadata) from the primary `CODEX_HOME` into
 * isolated multi-account sandbox directories.
 * NEVER touches credentials, `auth.json*`, SQLite databases, sessions, keys, or `.env`.
 * @module dsh-codex-link/domain/ecosystem-sync
 */

import { copyFile, lstat, mkdir, readdir, stat } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import type { EcosystemSyncResult } from '../common/types.ts'
import type { StoredAccountRecord } from './account-pool.ts'

const FORBIDDEN_FILE_PATTERNS = [
  /^auth\.json/i,
  /^\.env/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.sqlite/i,
  /\.lock$/i,
  /^credentials/i,
  /^secrets?/i,
  /token/i,
]

const FORBIDDEN_DIR_NAMES = new Set([
  '.system',
  '.remote-plugin-install-staging',
  '.git',
  'node_modules',
  'sessions',
  'archived_sessions',
  'log',
  'tmp',
  'app-server-control',
  'app-server-daemon',
  'shell_snapshots',
  'thread-writer-locks',
])

export function isSafeSyncFile(fileName: string): boolean {
  const base = basename(fileName)
  if (!base || base === '.' || base === '..') return false
  return !FORBIDDEN_FILE_PATTERNS.some((re) => re.test(base))
}

async function copySafeTree(srcDir: string, dstDir: string, maxDepth = 6): Promise<number> {
  if (maxDepth <= 0) return 0
  let copied = 0
  let entries
  try {
    entries = await readdir(srcDir, { withFileTypes: true })
  } catch {
    return 0
  }
  await mkdir(dstDir, { recursive: true, mode: 0o700 })
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const name = entry.name
    const srcPath = join(srcDir, name)
    const dstPath = join(dstDir, name)
    if (entry.isDirectory()) {
      if (FORBIDDEN_DIR_NAMES.has(name)) continue
      copied += await copySafeTree(srcPath, dstPath, maxDepth - 1)
    } else if (entry.isFile()) {
      if (!isSafeSyncFile(name)) continue
      const st = await lstat(srcPath).catch(() => null)
      if (!st || st.size > 5 * 1024 * 1024) continue // skip files > 5 MiB
      await copyFile(srcPath, dstPath)
      copied += 1
    }
  }
  return copied
}

async function countTopLevelEntries(dir: string): Promise<number> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.filter((e) => !e.isSymbolicLink() && !FORBIDDEN_DIR_NAMES.has(e.name) && isSafeSyncFile(e.name)).length
  } catch {
    return 0
  }
}

export async function syncPrimaryEcosystemToAccount(
  primaryHome: string,
  targetHome: string,
): Promise<{ skillsCopied: number; pluginsCopied: number; configCopied: boolean }> {
  const srcAbs = resolve(primaryHome)
  const dstAbs = resolve(targetHome)
  if (srcAbs === dstAbs) {
    return { skillsCopied: 0, pluginsCopied: 0, configCopied: false }
  }

  await mkdir(dstAbs, { recursive: true, mode: 0o700 })
  let configCopied = false
  let skillsCopied = 0
  let pluginsCopied = 0

  // 1. config.toml (MCP server config, TUI prefs, etc. — never contains OAuth tokens)
  const srcConfig = join(srcAbs, 'config.toml')
  const cfgStat = await stat(srcConfig).catch(() => null)
  if (cfgStat?.isFile() && cfgStat.size <= 1024 * 1024) {
    await copyFile(srcConfig, join(dstAbs, 'config.toml'))
    configCopied = true
  }

  // 2. User skills (skipping Codex's built-in `.system`)
  const srcSkills = join(srcAbs, 'skills')
  const skillsStat = await stat(srcSkills).catch(() => null)
  if (skillsStat?.isDirectory()) {
    const count = await countTopLevelEntries(srcSkills)
    const filesCopied = await copySafeTree(srcSkills, join(dstAbs, 'skills'))
    if (filesCopied > 0) skillsCopied = Math.max(count, 1)
  }

  // 3. Installed plugins cache/manifests (skipping staging & secrets)
  const srcPlugins = join(srcAbs, 'plugins')
  const pluginsStat = await stat(srcPlugins).catch(() => null)
  if (pluginsStat?.isDirectory()) {
    const filesCopied = await copySafeTree(srcPlugins, join(dstAbs, 'plugins'))
    if (filesCopied > 0) pluginsCopied = await countTopLevelEntries(srcPlugins)
  }

  return { skillsCopied, pluginsCopied, configCopied }
}

export async function syncEcosystemToPool(
  primaryHome: string,
  targets: readonly StoredAccountRecord[],
): Promise<EcosystemSyncResult> {
  const isolated = targets.filter((a) => !a.isPrimary && a.managedSandbox && a.codexHome)
  const details: EcosystemSyncResult['details'] = []
  let syncedCount = 0
  let totalSkills = 0
  let totalPlugins = 0
  let anyConfig = false

  for (const acc of isolated) {
    try {
      const res = await syncPrimaryEcosystemToAccount(primaryHome, acc.codexHome)
      syncedCount += 1
      totalSkills = Math.max(totalSkills, res.skillsCopied)
      totalPlugins = Math.max(totalPlugins, res.pluginsCopied)
      if (res.configCopied) anyConfig = true
      details.push({
        accountId: acc.id,
        alias: acc.alias,
        ok: true,
        ...res,
      })
    } catch (err) {
      details.push({
        accountId: acc.id,
        alias: acc.alias,
        ok: false,
        skillsCopied: 0,
        pluginsCopied: 0,
        configCopied: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  return {
    syncedAtMs: Date.now(),
    sourceHome: resolve(primaryHome),
    targetCount: isolated.length,
    syncedCount,
    skillsCopied: totalSkills,
    pluginsCopied: totalPlugins,
    configCopied: anyConfig,
    details,
  }
}
