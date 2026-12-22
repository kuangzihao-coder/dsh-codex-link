/**
 * Reads local Codex ecosystem metadata (MCP servers, Skills, Installed Plugins)
 * via `codex app-server` RPC for Tab 4 ("运行与生态").
 * @module dsh-codex-link/domain/ecosystem
 */

import type { EcosystemSnapshot, EcosystemSyncResult, McpServerSummary, PluginSummary, SkillSummary } from '../common/types.ts'

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}
}

export class EcosystemService {
  private cached: EcosystemSnapshot | null = null
  private lastSyncResult: EcosystemSyncResult | null = null
  private inFlight: Promise<EcosystemSnapshot> | null = null

  constructor(
    private readonly callRpc: <T>(method: string, params?: unknown) => Promise<T>,
    private readonly getDefaultCwd: () => string,
  ) {}

  get snapshot(): EcosystemSnapshot | null {
    return this.cached ? { ...this.cached, lastSync: this.lastSyncResult } : null
  }

  recordSyncResult(res: EcosystemSyncResult): void {
    this.lastSyncResult = res
    if (this.cached) {
      this.cached = { ...this.cached, lastSync: res }
    }
  }

  async refresh(cwd?: string): Promise<EcosystemSnapshot> {
    if (this.inFlight) return this.inFlight
    this.inFlight = (async () => {
      const targetCwd = cwd || this.getDefaultCwd()
      const errors: string[] = []
      const mcpServers: McpServerSummary[] = []
      const skills: SkillSummary[] = []
      const plugins: PluginSummary[] = []

      // 1. MCP servers
      try {
        const res = await this.callRpc<unknown>('mcpServerStatus/list', {})
        const list = Array.isArray(asRecord(res).data) ? (asRecord(res).data as unknown[]) : []
        for (const item of list) {
          const r = asRecord(item)
          const name = typeof r.name === 'string' ? r.name : ''
          if (!name) continue
          const toolsObj = asRecord(r.tools)
          const toolCount = Array.isArray(r.tools) ? r.tools.length : Object.keys(toolsObj).length
          const status = typeof r.authStatus === 'string' ? r.authStatus : 'ready'
          mcpServers.push({ name, status, toolCount })
        }
      } catch (err) {
        errors.push(`MCP: ${err instanceof Error ? err.message : String(err)}`)
      }

      // 2. Skills
      try {
        const res = await this.callRpc<unknown>('skills/list', { cwds: [targetCwd] })
        const groups = Array.isArray(asRecord(res).data) ? (asRecord(res).data as unknown[]) : []
        const seen = new Set<string>()
        for (const group of groups) {
          const g = asRecord(group)
          const list = Array.isArray(g.skills) ? (g.skills as unknown[]) : []
          for (const s of list) {
            const sr = asRecord(s)
            const name = typeof sr.name === 'string' ? sr.name : ''
            if (!name || seen.has(name)) continue
            seen.add(name)
            skills.push({
              name,
              description: typeof sr.description === 'string' ? sr.description.slice(0, 140) : '',
              scope: typeof sr.scope === 'string' ? sr.scope : 'user',
            })
          }
        }
      } catch (err) {
        errors.push(`Skills: ${err instanceof Error ? err.message : String(err)}`)
      }

      // 3. Installed plugins
      try {
        const res = await this.callRpc<unknown>('plugin/installed', { cwds: [targetCwd] })
        const markets = Array.isArray(asRecord(res).marketplaces) ? (asRecord(res).marketplaces as unknown[]) : []
        for (const m of markets) {
          const mr = asRecord(m)
          const mName = typeof mr.name === 'string' ? mr.name : 'marketplace'
          const pList = Array.isArray(mr.plugins) ? (mr.plugins as unknown[]) : []
          for (const p of pList) {
            const pr = asRecord(p)
            const id = typeof pr.id === 'string' ? pr.id : typeof pr.name === 'string' ? pr.name : ''
            if (!id) continue
            plugins.push({
              id,
              name: typeof pr.name === 'string' ? pr.name : id,
              marketplace: mName,
              installed: pr.installed !== false,
            })
          }
        }
      } catch (err) {
        errors.push(`Plugins: ${err instanceof Error ? err.message : String(err)}`)
      }

      this.cached = {
        fetchedAtMs: Date.now(),
        mcpServers,
        skills,
        plugins,
        error: errors.length > 0 && mcpServers.length === 0 && skills.length === 0 && plugins.length === 0 ? errors.join('; ') : null,
        lastSync: this.lastSyncResult,
      }
      return this.cached
    })().finally(() => {
      this.inFlight = null
    })
    return this.inFlight
  }
}
