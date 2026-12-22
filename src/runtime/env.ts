/**
 * Environment resolution, binary discovery, and proxy overlay for Codex CLI.
 * Preserves the user's primary Codex login by default (zero re-login).
 * @module dsh-codex-link/runtime/env
 */

import { accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import type { RuntimeConfig } from '../common/types.ts'

const EXTRA_BIN_DIRS = [
  '.npm-global/bin',
  '.local/bin',
  '.bun/bin',
  '.volta/bin',
  'bin',
]

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function buildAugmentedPath(basePath: string | undefined, extraDirs: readonly string[] = []): string {
  const home = homedir()
  const parts = (basePath ?? '').split(delimiter).filter(Boolean)
  const seen = new Set(parts)
  const candidates = [
    ...extraDirs,
    ...EXTRA_BIN_DIRS.map((rel) => join(home, rel)),
    '/var/apps/fn-deepseek-harness/home/.npm-global/bin',
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ]
  for (const dir of candidates) {
    if (dir && !seen.has(dir)) {
      seen.add(dir)
      parts.push(dir)
    }
  }
  return parts.join(delimiter)
}

export function resolveCodexBinary(config: Pick<RuntimeConfig, 'codexBin'>, env: NodeJS.ProcessEnv = process.env): string {
  const configured = config.codexBin.trim() || env.CODEX_PATH?.trim() || ''
  if (configured) return configured
  const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex'] : ['codex']
  const pathDirs = buildAugmentedPath(env.PATH).split(delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    for (const name of names) {
      const full = join(dir, name)
      if (isExecutable(full)) return full
    }
  }
  return 'codex'
}

export function resolveDefaultCodexHome(
  config: Pick<RuntimeConfig, 'codexHome'>,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (config.codexHome.trim()) return config.codexHome.trim()
  if (env.CODEX_HOME?.trim()) return env.CODEX_HOME.trim()
  return join(homedir(), '.codex')
}

export function buildCodexEnv(
  config: Pick<RuntimeConfig, 'codexHome' | 'proxyUrl'>,
  baseEnv: NodeJS.ProcessEnv = process.env,
  accountOverrides?: { readonly codexHome?: string; readonly proxyUrl?: string },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  env.PATH = buildAugmentedPath(baseEnv.PATH)
  const effectiveHome = accountOverrides?.codexHome?.trim() || config.codexHome.trim()
  if (effectiveHome) {
    env.CODEX_HOME = effectiveHome
  }
  const proxy = accountOverrides?.proxyUrl?.trim() || config.proxyUrl.trim()
  if (proxy) {
    env.HTTPS_PROXY = proxy
    env.HTTP_PROXY = proxy
    env.ALL_PROXY = proxy
    env.https_proxy = proxy
    env.http_proxy = proxy
    env.all_proxy = proxy
    const existingNoProxy = env.NO_PROXY ?? env.no_proxy ?? ''
    const merged = new Set(
      existingNoProxy
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    )
    merged.add('127.0.0.1')
    merged.add('localhost')
    merged.add('::1')
    env.NO_PROXY = [...merged].join(',')
    env.no_proxy = env.NO_PROXY
  }
  return env
}

export function resolveAbsoluteDirs(dirs: readonly string[], cwd: string): string[] {
  const out: string[] = []
  for (const raw of dirs) {
    const d = raw.trim()
    if (!d) continue
    out.push(isAbsolute(d) ? d : join(cwd, d))
  }
  return out
}
