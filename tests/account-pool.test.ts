/**
 * Unit tests for Phase 2 multi-account pool:
 * - Sandbox lifecycle, atomic accounts.json + .last-good recovery, safe remove guard
 * - auth.json validation & 0600 atomic import with .bak backup
 * - Routing policies (manual_order, highest_quota, expiry_first, round_robin)
 * - API key fallback modes & pre-emptive low-quota switching
 * - Error classification (rate_limit, auth, tos circuit breaker, jitter-safe network)
 * - Strict whitelist ecosystem sync (excludes auth.json, .env, keys, sqlite, sessions)
 */

import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PRIMARY_ACCOUNT_ID } from '../src/common/constants.ts'
import { defaultRuntimeConfig } from '../src/common/format.ts'
import type { RuntimeConfig } from '../src/common/types.ts'
import { AccountPool, classifyCodexError, validateAuthJsonText } from '../src/domain/account-pool.ts'
import { isSafeSyncFile, syncEcosystemToPool } from '../src/domain/ecosystem-sync.ts'
import { emptyAccountInfo, emptyQuotaSnapshot } from '../src/domain/quota.ts'

const tmpDirs: string[] = []
async function makeTmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'dsh-codex-pool-test-'))
  tmpDirs.push(d)
  return d
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!
    await rm(d, { recursive: true, force: true })
  }
})

describe('domain/account-pool', () => {
  it('bootstraps primary, creates/removes isolated sandboxes safely, and recovers from corrupt accounts.json via .last-good', async () => {
    const dir = await makeTmp()
    const extDir = await makeTmp()
    const cfg = defaultRuntimeConfig()

    const pool = new AccountPool({ dataDir: dir, getConfig: () => cfg })
    await pool.load()
    expect(pool.list()).toHaveLength(1)
    expect(pool.activeAccountId).toBe(PRIMARY_ACCOUNT_ID)

    const sandbox = await pool.createSandboxAccount({ alias: '备用 Plus', proxyUrl: 'http://127.0.0.1:7891' })
    expect(sandbox.managedSandbox).toBe(true)
    expect(sandbox.codexHome.startsWith(join(dir, 'accounts'))).toBe(true)
    expect(pool.resolveProxyUrl(sandbox.id)).toBe('http://127.0.0.1:7891')
    expect(pool.resolveAccountRef('#2')?.id).toBe(sandbox.id)
    expect(pool.resolveAccountRef('备用 Plus')?.id).toBe(sandbox.id)

    // Link external directory
    const linked = await pool.linkExternalDirectory({ codexHome: extDir, alias: '外部工作号' })
    expect(linked.managedSandbox).toBe(false)
    expect(pool.list()).toHaveLength(3)

    // Import auth.json with 0600 + .bak on overwrite
    expect(validateAuthJsonText('not json').valid).toBe(false)
    expect(validateAuthJsonText('{}').valid).toBe(false)
    const sampleAuth = JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'tok1', refresh_token: 'ref1' } })
    await pool.writeAuthJsonToAccount(sandbox.id, sampleAuth)
    await pool.writeAuthJsonToAccount(
      sandbox.id,
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'tok2', refresh_token: 'ref2' } }),
    )
    const st = await stat(join(sandbox.codexHome, 'auth.json'))
    expect(st.mode & 0o777).toBe(0o600)
    const bakText = await readFile(join(sandbox.codexHome, 'auth.json.bak'), 'utf8')
    expect(bakText).toContain('tok1')

    // Corrupt accounts.json and verify self-healing reload from accounts.json.last-good
    await pool.flush()
    await writeFile(join(dir, 'accounts.json'), '{broken json', 'utf8')
    const recovered = new AccountPool({ dataDir: dir, getConfig: () => cfg })
    await recovered.load()
    expect(recovered.list().length).toBeGreaterThanOrEqual(2)

    // Removing managed sandbox deletes its sandbox dir; removing linked external dir NEVER deletes external dir!
    const removed1 = await pool.removeAccount(sandbox.id)
    expect(removed1.removedSandboxDir).toBe(sandbox.codexHome)
    await expect(access(sandbox.codexHome)).rejects.toThrow()

    const removed2 = await pool.removeAccount(linked.id)
    expect(removed2.removedSandboxDir).toBeNull()
    await expect(access(extDir)).resolves.toBeUndefined()

    // Primary cannot be removed
    await expect(pool.removeAccount(PRIMARY_ACCOUNT_ID)).rejects.toThrow('主账号不可删除')
  })

  it('routes accurately across manual_order, highest_quota, expiry_first, round_robin, apiKeyFallback and low-quota threshold', async () => {
    const dir = await makeTmp()
    let cfg: RuntimeConfig = { ...defaultRuntimeConfig(), poolPolicy: 'manual_order', apiKeyFallback: 'after_chatgpt' }
    const pool = new AccountPool({ dataDir: dir, getConfig: () => cfg })
    await pool.load()

    const a2 = await pool.createSandboxAccount({ alias: '账号2' })
    const a3 = await pool.createSandboxAccount({ alias: 'API备用' })

    const nowSec = Math.floor(Date.now() / 1000)

    // Primary: 5h 30% resetting in 3h, weekly 80%
    pool.updateAccountIdentity(PRIMARY_ACCOUNT_ID, {
      ...emptyAccountInfo('/home/p'),
      authenticated: true,
      type: 'chatgpt',
      planType: 'plus',
    })
    pool.updateAccountQuota(PRIMARY_ACCOUNT_ID, {
      ...emptyQuotaSnapshot(),
      fetchedAtMs: Date.now(),
      source: 'rpc',
      fiveHours: { remainingPercent: 30, usedPercent: 70, windowMinutes: 300, resetsAtSec: nowSec + 3 * 3600 },
      weekly: { remainingPercent: 80, usedPercent: 20, windowMinutes: 10080, resetsAtSec: nowSec + 86400 * 4 },
    })

    // Account 2: 5h 90% resetting in 1h (both higher quota AND sooner reset!)
    pool.updateAccountIdentity(a2.id, {
      ...emptyAccountInfo(a2.codexHome),
      authenticated: true,
      type: 'chatgpt',
      planType: 'pro',
    })
    pool.updateAccountQuota(a2.id, {
      ...emptyQuotaSnapshot(),
      fetchedAtMs: Date.now(),
      source: 'rpc',
      fiveHours: { remainingPercent: 90, usedPercent: 10, windowMinutes: 300, resetsAtSec: nowSec + 3600 },
      weekly: { remainingPercent: 95, usedPercent: 5, windowMinutes: 10080, resetsAtSec: nowSec + 86400 * 5 },
    })

    // Account 3: API Key
    pool.updateAccountIdentity(a3.id, {
      ...emptyAccountInfo(a3.codexHome),
      authenticated: true,
      type: 'apiKey',
      planType: 'API Key',
    })

    // 1. manual_order: primary is active -> primary first, a2 second, apiKey last
    expect(pool.rankCandidates().map((a) => a.id)).toEqual([PRIMARY_ACCOUNT_ID, a2.id, a3.id])

    // 2. highest_quota: a2 (90%) beats primary (30%), apiKey still last under after_chatgpt
    cfg = { ...cfg, poolPolicy: 'highest_quota' }
    expect(pool.rankCandidates().map((a) => a.id)).toEqual([a2.id, PRIMARY_ACCOUNT_ID, a3.id])

    // 3. mixed_order: apiKey (score 100) joins highest_quota pool directly
    cfg = { ...cfg, poolPolicy: 'highest_quota', apiKeyFallback: 'mixed_order' }
    expect(pool.rankCandidates()[0]?.id).toBe(a3.id)

    // 4. expiry_first: a2 resets in 1h < primary 3h -> a2 first
    cfg = { ...cfg, poolPolicy: 'expiry_first', apiKeyFallback: 'after_chatgpt' }
    expect(pool.rankCandidates().map((a) => a.id)).toEqual([a2.id, PRIMARY_ACCOUNT_ID, a3.id])

    // 5. round_robin: mark a2 recently used -> primary goes first
    cfg = { ...cfg, poolPolicy: 'round_robin' }
    pool.recordSuccess(a2.id)
    expect(pool.rankCandidates()[0]?.id).toBe(PRIMARY_ACCOUNT_ID)

    // 6. autoSwitchBelowPercent: primary is 30%, threshold 35% -> skips primary in favor of a2!
    cfg = { ...cfg, poolPolicy: 'manual_order', autoSwitchBelowPercent: 35 }
    expect(pool.rankCandidates()[0]?.id).toBe(a2.id)
  })

  it('classifies errors accurately with jitter-safe network handling and TOS circuit breaker', async () => {
    const dir = await makeTmp()
    const pool = new AccountPool({ dataDir: dir, getConfig: () => defaultRuntimeConfig() })
    await pool.load()

    expect(classifyCodexError('You have hit your usage limit (429)').kind).toBe('rate_limit')
    expect(classifyCodexError('Unauthorized: invalid API key').kind).toBe('auth')
    const tos = classifyCodexError('Account suspended due to Terms of Service violation')
    expect(tos.kind).toBe('tos')
    expect(tos.failoverAllowed).toBe(false)
    const net = classifyCodexError('fetch failed: ECONNRESET proxy timeout')
    expect(net.kind).toBe('network')

    // Network jitter must NOT mark authRequired or cooldown
    pool.updateAccountIdentity(PRIMARY_ACCOUNT_ID, { ...emptyAccountInfo('/p'), authenticated: true, type: 'chatgpt' })
    pool.recordFailure(PRIMARY_ACCOUNT_ID, net)
    expect(pool.get(PRIMARY_ACCOUNT_ID)?.authRequired).toBe(false)
    expect(pool.isInCooldown(pool.get(PRIMARY_ACCOUNT_ID)!)).toBe(false)

    // TOS must quarantine account until explicitly cleared
    pool.recordFailure(PRIMARY_ACCOUNT_ID, tos)
    expect(pool.get(PRIMARY_ACCOUNT_ID)?.tosQuarantined).toBe(true)
    expect(pool.isEligible(pool.get(PRIMARY_ACCOUNT_ID)!)).toBe(false)

    await pool.clearCooldown(PRIMARY_ACCOUNT_ID)
    expect(pool.get(PRIMARY_ACCOUNT_ID)?.tosQuarantined).toBe(false)
  })
})

describe('domain/ecosystem-sync', () => {
  it('syncs config.toml, user skills, and plugins while strictly excluding credentials, secrets, and sqlite DBs', async () => {
    const primaryHome = await makeTmp()
    const dataDir = await makeTmp()
    const pool = new AccountPool({ dataDir, getConfig: () => defaultRuntimeConfig() })
    await pool.load()
    const sandbox = await pool.createSandboxAccount({ alias: '沙箱1' })

    // Populate primary with both safe customizations and sensitive files
    await writeFile(join(primaryHome, 'config.toml'), '[mcp_servers.demo]\ncommand = "echo"\n', 'utf8')
    await writeFile(join(primaryHome, 'auth.json'), '{"tokens":{"access_token":"SECRET"}}', 'utf8')
    await writeFile(join(primaryHome, 'state_5.sqlite'), 'db-data', 'utf8')
    await mkdir(join(primaryHome, 'skills', 'my-skill'), { recursive: true })
    await mkdir(join(primaryHome, 'skills', '.system'), { recursive: true })
    await writeFile(join(primaryHome, 'skills', 'my-skill', 'SKILL.md'), '# My Skill\n', 'utf8')
    await writeFile(join(primaryHome, 'skills', 'my-skill', '.env'), 'SECRET=1\n', 'utf8')
    await writeFile(join(primaryHome, 'skills', 'my-skill', 'priv.key'), 'KEY', 'utf8')
    await writeFile(join(primaryHome, 'skills', '.system', 'builtin.md'), 'sys', 'utf8')
    await mkdir(join(primaryHome, 'plugins', 'cache', 'demo-plugin'), { recursive: true })
    await writeFile(join(primaryHome, 'plugins', 'cache', 'demo-plugin', 'manifest.json'), '{"name":"demo"}', 'utf8')

    expect(isSafeSyncFile('SKILL.md')).toBe(true)
    expect(isSafeSyncFile('auth.json')).toBe(false)
    expect(isSafeSyncFile('.env.local')).toBe(false)
    expect(isSafeSyncFile('cert.pem')).toBe(false)
    expect(isSafeSyncFile('logs_2.sqlite')).toBe(false)

    const result = await syncEcosystemToPool(primaryHome, pool.list())
    expect(result.targetCount).toBe(1)
    expect(result.syncedCount).toBe(1)
    expect(result.configCopied).toBe(true)
    expect(result.skillsCopied).toBe(1)

    // Verify safe files copied
    const copiedCfg = await readFile(join(sandbox.codexHome, 'config.toml'), 'utf8')
    expect(copiedCfg).toContain('mcp_servers.demo')
    const copiedSkill = await readFile(join(sandbox.codexHome, 'skills', 'my-skill', 'SKILL.md'), 'utf8')
    expect(copiedSkill).toContain('My Skill')
    const copiedPlugin = await readFile(join(sandbox.codexHome, 'plugins', 'cache', 'demo-plugin', 'manifest.json'), 'utf8')
    expect(copiedPlugin).toContain('demo')

    // Verify forbidden files & dirs were NEVER copied
    await expect(access(join(sandbox.codexHome, 'auth.json'))).rejects.toThrow()
    await expect(access(join(sandbox.codexHome, 'state_5.sqlite'))).rejects.toThrow()
    await expect(access(join(sandbox.codexHome, 'skills', 'my-skill', '.env'))).rejects.toThrow()
    await expect(access(join(sandbox.codexHome, 'skills', 'my-skill', 'priv.key'))).rejects.toThrow()
    await expect(access(join(sandbox.codexHome, 'skills', '.system'))).rejects.toThrow()
  })
})
