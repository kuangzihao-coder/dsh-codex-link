/**
 * End-to-end integration tests for Phase 1 + Phase 2:
 * - Multi-step tool loop, approval bridging, disjoint token usage, auxiliary title generation
 * - Multi-account automatic failover on pre-output RATE_LIMIT with seamless context handoff
 * - TOS quarantine circuit breaker (stops auto-failover immediately)
 * - Device-code login start + account/login/completed notification settlement
 * - HTTP route auth guards & Phase 2 multi-account endpoints + /codex pool commands
 */

import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import { PRIMARY_ACCOUNT_ID, PROVIDER_ID, ROUTE_PREFIX, TOOL_NAME } from '../src/common/constants.ts'
import { defaultRuntimeConfig } from '../src/common/format.ts'
import { AccountLoginManager } from '../src/domain/account-login.ts'
import { AccountPool } from '../src/domain/account-pool.ts'
import { CodexModelCatalog } from '../src/domain/model-catalog.ts'
import { QuotaService } from '../src/domain/quota.ts'
import { SessionStore } from '../src/domain/session-store.ts'
import { CodexLinkAdapter } from '../src/provider/adapter.ts'
import { CodexSessionManager } from '../src/provider/session-manager.ts'
import { CodexRpcPool } from '../src/runtime/rpc-pool.ts'
import { createCodexCommand } from '../src/transport/commands.ts'
import { registerHttpRoutes } from '../src/transport/http-routes.ts'

const tmpDirs: string[] = []
async function makeTmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'dsh-codex-link-e2e-'))
  tmpDirs.push(d)
  return d
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!
    await rm(d, { recursive: true, force: true })
  }
})

/**
 * Deterministic fake `codex app-server` driven by `CODEX_HOME` basename / markers:
 * - Supports `initialize`, `model/list`, `account/read`, `account/rateLimits/read`,
 *   `account/login/start` (`chatgptDeviceCode` + auto-complete notification!),
 *   `thread/start`, `thread/resume`, `turn/start`, tool approvals, and simulated
 *   RATE_LIMIT / TOS errors based on prompt keywords and CODEX_HOME.
 */
const FAKE_SERVER_SCRIPT = `
import { basename } from 'node:path';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const home = process.env.CODEX_HOME || process.cwd();
const tag = basename(home);
let reqId = 1000;
let loggedInEmail = tag.includes('unauth') ? null : tag + '@example.com';
const pendingReqs = new Map();

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id != null && !msg.method) {
    const cb = pendingReqs.get(msg.id);
    if (cb) {
      pendingReqs.delete(msg.id);
      cb(msg.result);
    }
    return;
  }
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { userAgent: 'codex/0.177.4-fake', codexHome: home, platformFamily: 'unix', platformOs: 'linux' } });
    return;
  }
  if (msg.method === 'initialized') return;
  if (msg.method === 'account/read') {
    if (!loggedInEmail) {
      send({ id: msg.id, result: { account: null, requiresOpenaiAuth: true } });
    } else {
      send({ id: msg.id, result: { account: { type: 'chatgpt', email: loggedInEmail, planType: 'plus', workspaceName: null } } });
    }
    return;
  }
  if (msg.method === 'account/rateLimits/read') {
    send({
      id: msg.id,
      result: {
        ordinaryUsageAllowed: true,
        rateLimitsByLimitId: {
          codex: {
            planType: 'plus',
            primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 7200 },
            secondary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 86400 * 5 },
          },
        },
      },
    });
    return;
  }
  if (msg.method === 'account/login/start') {
    if (msg.params?.type === 'chatgptDeviceCode') {
      const loginId = 'login_dev_1';
      send({
        id: msg.id,
        result: { type: 'chatgptDeviceCode', loginId, verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234' },
      });
      setTimeout(() => {
        loggedInEmail = 'newuser@openai.com';
        send({ method: 'account/login/completed', params: { loginId, success: true, error: null } });
      }, 30);
      return;
    }
    send({ id: msg.id, result: { type: msg.params?.type || 'apiKey' } });
    return;
  }
  if (msg.method === 'account/login/cancel') {
    send({ id: msg.id, result: { status: 'canceled' } });
    return;
  }
  if (msg.method === 'model/list') {
    send({
      id: msg.id,
      result: {
        data: [{
          id: 'gpt-6.3-astra',
          model: 'gpt-6.3-astra',
          displayName: 'GPT-6.3-Astra',
          description: 'Fake model',
          isDefault: true,
          hidden: false,
          supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
          defaultReasoningEffort: 'low',
          inputModalities: ['text', 'image'],
        }],
        nextCursor: null,
      },
    });
    return;
  }
  if (['thread/start', 'thread/resume', 'turn/start'].includes(msg.method)) {
    appendFileSync(new URL('./paths.jsonl', import.meta.url), JSON.stringify([msg.method, msg.params.cwd, msg.params.sandboxPolicy?.writableRoots]) + '\\n');
  }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    appendFileSync(new URL('./threads.jsonl', import.meta.url), JSON.stringify([msg.method, tag, msg.params.config ?? null]) + '\\n');
  }
  if (msg.method === 'thread/start') {
    const tid = msg.params?.ephemeral ? 'thr_aux_' + tag : 'thr_main_' + tag;
    send({ id: msg.id, result: { thread: { id: tid } } });
    return;
  }
  if (msg.method === 'thread/resume') {
    send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
    return;
  }
  if (msg.method === 'turn/start') {
    const { threadId, input } = msg.params;
    const text = (input ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\\n');
    if (!text.includes('USAGE_REPLAY')) send({ id: msg.id, result: { turn: { id: 'turn_1' } } });

    if (text.includes('USAGE_REPLAY')) {
      const report = (turnId, totalTokens, inputTokens, cachedInputTokens, outputTokens) => {
        send({ method: 'thread/tokenUsage/updated', params: {
          threadId, turnId, tokenUsage: {
            total: { totalTokens, inputTokens: totalTokens - outputTokens, outputTokens },
            last: { totalTokens: inputTokens + outputTokens, inputTokens, cachedInputTokens, outputTokens },
            modelContextWindow: 258400,
          },
        } })
      }
      report('previous-turn', 3715877, 106112, 105620, 406)
      send({ method: 'item/started', params: {
        threadId, item: { type: 'commandExecution', id: 'cmd_replay', command: 'echo test', status: 'inProgress' },
      } })
      send({ method: 'item/completed', params: {
        threadId, item: { type: 'commandExecution', id: 'cmd_replay', command: 'echo test', status: 'completed', exitCode: 0 },
      } })
      report('turn_1', 3822739, 106554, 106109, 308)
      report('turn_1', 3929854, 106927, 106551, 188)
      report('previous-turn', 3715877, 106112, 105620, 406)
      send({ method: 'item/agentMessage/delta', params: { threadId, itemId: 'reply', delta: 'Done' } })
      send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn_1', status: 'completed' } } })
      // Flush the turn/start response last to exercise early notifications.
      send({ id: msg.id, result: { turn: { id: 'turn_1' } } })
      return
    }
    if (threadId.startsWith('thr_aux_')) {
      send({ method: 'item/agentMessage/delta', params: { threadId, itemId: 'am_aux', delta: 'Generated Title' } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn_1', status: 'completed' } } });
      return;
    }

    // Simulate primary hitting RATE_LIMIT before emitting any text -> triggers transparent failover!
    if (text.includes('TRIGGER_RATE_LIMIT') && tag === 'primary-home') {
      send({
        method: 'turn/completed',
        params: {
          threadId,
          turn: {
            id: 'turn_1',
            status: 'failed',
            error: { message: 'You have hit your usage limit (429 rate limit)', codexErrorInfo: 'UsageLimitExceeded' },
          },
        },
      });
      return;
    }

    // Simulate primary hitting TOS ban -> triggers circuit breaker and halts failover!
    if (text.includes('TRIGGER_TOS') && tag === 'primary-home') {
      send({
        method: 'turn/completed',
        params: {
          threadId,
          turn: {
            id: 'turn_1',
            status: 'failed',
            error: { message: 'Account suspended due to Terms of Service violation' },
          },
        },
      });
      return;
    }

    if (text.includes('USE_TOOL')) {
      send({ method: 'item/reasoning/summaryTextDelta', params: { threadId, itemId: 'r1', delta: 'Checking files...' } });
      send({
        method: 'item/started',
        params: {
          threadId,
          item: {
            type: 'commandExecution',
            id: 'cmd_1',
            command: 'echo hello',
            cwd: process.cwd(),
            status: 'inProgress',
            commandActions: [{ type: 'unknown', command: 'echo hello' }],
            aggregatedOutput: '',
            exitCode: null,
            durationMs: null,
          },
        },
      });
      const srvId = reqId++;
      pendingReqs.set(srvId, (decisionRes) => {
        send({ method: 'item/commandExecution/outputDelta', params: { threadId, itemId: 'cmd_1', delta: 'hello\\n' } });
        send({
          method: 'item/completed',
          params: {
            threadId,
            item: {
              type: 'commandExecution',
              id: 'cmd_1',
              command: 'echo hello',
              cwd: process.cwd(),
              status: decisionRes?.decision === 'accept' ? 'completed' : 'declined',
              commandActions: [{ type: 'unknown', command: 'echo hello' }],
              aggregatedOutput: 'hello\\n',
              exitCode: decisionRes?.decision === 'accept' ? 0 : 1,
              durationMs: 15,
            },
          },
        });
        send({
          method: 'thread/tokenUsage/updated',
          params: {
            threadId,
            tokenUsage: {
              total: { totalTokens: 600, inputTokens: 500, cachedInputTokens: 200, cacheWriteInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 20 },
              last: { totalTokens: 600, inputTokens: 500, cachedInputTokens: 200, cacheWriteInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 20 },
              modelContextWindow: 272000,
            },
          },
        });
        send({ method: 'item/agentMessage/delta', params: { threadId, itemId: 'am_1', delta: 'Done: ' + decisionRes?.decision } });
        send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn_1', status: 'completed' } } });
      });
      send({
        id: srvId,
        method: 'item/commandExecution/requestApproval',
        params: { threadId, turnId: 'turn_1', itemId: 'cmd_1', command: 'echo hello', reason: 'Run echo' },
      });
      return;
    }

    send({ method: 'item/agentMessage/delta', params: { threadId, itemId: 'am_2', delta: '[' + tag + '] ' + text } });
    send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn_1', status: 'completed' } } });
  }
});
`

async function createFakeHarness(dir: string) {
  const fakeBin = join(dir, 'fake-codex.sh')
  const fakeScript = join(dir, 'fake-codex.mjs')
  await writeFile(fakeScript, FAKE_SERVER_SCRIPT, 'utf8')
  await writeFile(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, { mode: 0o755 })

  const primaryHome = join(dir, 'primary-home')
  const cfg = {
    ...defaultRuntimeConfig(),
    codexBin: fakeBin,
    codexHome: primaryHome,
    approvalPolicy: 'on-request' as const,
  }
  const sessionStore = new SessionStore(dir)
  const pool = new AccountPool({ dataDir: dir, getConfig: () => cfg })
  await pool.load()

  const approvalCalls: string[] = []
  let mgr!: CodexSessionManager
  let loginMgr!: AccountLoginManager

  const rpcPool = new CodexRpcPool({
    pool,
    clientVersion: '0.2.0-test',
    getConfig: () => cfg,
    getAuxCwd: () => dir,
    onNotification: (accId, n) => {
      loginMgr?.handleNotification(accId, n)
      mgr?.handleNotification(accId, n)
    },
    onServerRequest: (accId, r) => mgr.handleServerRequest(accId, r),
    idleTtlMs: 0,
  })

  const quotaService = new QuotaService({
    pool,
    callRpc: (accId, m, p) => rpcPool.call(accId, m, p),
    getConfig: () => cfg,
    isAnyTurnActive: () => mgr.isAnyTurnActive,
  })

  loginMgr = new AccountLoginManager({
    pool,
    rpcPool,
    onAuthenticated: async (accId) => {
      await quotaService.refreshAccount(accId, true)
    },
  })

  const catalog = new CodexModelCatalog({
    callRpc: (m, p) => rpcPool.call(pool.activeAccountId, m, p),
    getCodexHome: () => pool.resolveCodexHome(pool.activeAccountId),
    getConfig: () => cfg,
  })

  mgr = new CodexSessionManager({
    getRpc: (accId) => rpcPool.getClient(accId),
    getDefaultAccountId: () => pool.activeAccountId,
    getAccountOverrides: (accountId) => ({ codexHome: pool.resolveCodexHome(accountId) }),
    onContextWindow: (home, model, cw, override) => catalog.recordContextWindow(home, model, cw, override),
    sessionStore,
    mediaDir: join(dir, 'media'),
    getConfig: () => cfg,
    getAgent: (sid) => sid === 'no-agent' ? undefined : ({
      id: sid, session: { header: { cwd: join(dir, '项目 A') } },
    }) as never,
    getDefaultCwd: () => dir,
    askApproval: async (_agent, params) => {
      approvalCalls.push(params.reason)
      return 'allowed-once'
    },
    onAccountSuccess: (accId) => pool.recordSuccess(accId),
    onAccountFailure: (accId, failure) => pool.recordFailure(accId, failure),
  })

  const adapter = new CodexLinkAdapter({
    catalog,
    sessions: mgr,
    pool,
    getRpc: (accId) => rpcPool.getClient(accId),
    getVersion: () => rpcPool.version,
    getConfig: () => cfg,
    getAuxCwd: () => dir,
  })

  return { cfg, pool, rpcPool, quotaService, loginMgr, catalog, mgr, adapter, approvalCalls, sessionStore }
}

describe('CodexRpcPool + Multi-Account Failover + Login + Routes', () => {
  it('uses the DSH session workspace for starts, resumes, turns and sandbox writes', async () => {
    const dir = await makeTmp()
    const { mgr, adapter, rpcPool, sessionStore } = await createFakeHarness(dir)
    const workspace = join(dir, '项目 A')
    await mkdir(workspace)
    const ask = async (sessionId: string) => {
      for await (const _ of adapter.stream({
        provider: PROVIDER_ID, model: 'gpt-6.3-astra', sessionId: sessionId as never,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
      })) { /* drain */ }
    }
    try {
      await ask('project')
      mgr.disposeSession('project')
      await ask('project')
      mgr.disposeSession('project')
      await ask('no-agent')
      const rows = (await readFile(join(dir, 'paths.jsonl'), 'utf8')).trim().split('\n').map(row => JSON.parse(row))
      expect(rows).toEqual([
        ['thread/start', workspace, null], ['turn/start', workspace, [workspace]],
        ['thread/resume', workspace, null], ['turn/start', workspace, [workspace]],
        ['thread/start', dir, null], ['turn/start', dir, [dir]],
      ])
    } finally {
      mgr.disposeAll()
      await sessionStore.flush()
      await rpcPool.disposeAll()
    }
  })

  it('applies the account limit only on extended thread starts, resumes and auxiliary requests', async () => {
    const dir = await makeTmp()
    const { cfg, rpcPool, mgr, adapter, sessionStore } = await createFakeHarness(dir)
    const model = 'gpt-6.3-astra'
    const invoke = async (sid?: string) => {
      for await (const _ of adapter.stream({
        provider: PROVIDER_ID, sessionId: sid as never, model,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
      })) { /* drain */ }
    }
    try {
      await mkdir(cfg.codexHome, { recursive: true })
      await writeFile(join(cfg.codexHome, 'models_cache.json'), JSON.stringify({
        models: [{ slug: model, context_window: 272000, max_context_window: 872000 }],
      }))
      await invoke('default-session')
      cfg.contextWindowMode = 'extended'
      await invoke('default-session') // active thread keeps its settings
      await invoke('second-session')
      mgr.disposeSession('second-session')
      await invoke('second-session')
      await invoke()
      const config = { model_context_window: 872000 }
      const rows = (await readFile(join(dir, 'threads.jsonl'), 'utf8')).trim().split('\n').map((r) => JSON.parse(r))
      expect(rows).toEqual([
        ['thread/start', 'primary-home', null],
        ['thread/start', 'primary-home', config],
        ['thread/resume', 'primary-home', config],
        ['thread/start', 'primary-home', config],
      ])
    } finally {
      mgr.disposeAll()
      await sessionStore.flush()
      await rpcPool.disposeAll()
    }
  })

  it('ignores replayed turn usage on resume and keeps samples ordered across a tool boundary', async () => {
    const dir = await makeTmp()
    const { mgr, adapter, sessionStore, rpcPool } = await createFakeHarness(dir)
    const model = 'gpt-6.3-astra'
    sessionStore.set('resumed', 'thr_main_primary-home', model)
    const step = async () => {
      const chunks: StreamChunk[] = []
      for await (const chunk of adapter.stream({
        provider: PROVIDER_ID, model, sessionId: 'resumed' as never,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'USAGE_REPLAY' }] }],
      })) chunks.push(chunk)
      return chunks
    }
    try {
      const first = await step()
      expect(first.some(c => c.type === 'block-end' && c.block.type === 'tool-call')).toBe(true)
      expect(first.some(c => c.type === 'usage')).toBe(false)
      const second = await step()
      expect(second.filter(c => c.type === 'usage')).toEqual([{
        type: 'usage', usage: { inputTokens: 376, cacheReadTokens: 106551, outputTokens: 188, totalTokens: 107115 },
      }])
      expect(mgr.getStats('resumed')).toMatchObject({
        running: false, threadTotalTokens: 3929854,
        lastUsage: { totalTokens: 107115, contextWindow: 258400 },
      })
    } finally {
      mgr.disposeAll()
      await sessionStore.flush()
      await rpcPool.disposeAll()
    }
  })

  it('runs a multi-step tool turn with approval bridging, token usage, and auxiliary title generation', async () => {
    const dir = await makeTmp()
    const { rpcPool, mgr, adapter, approvalCalls } = await createFakeHarness(dir)

    try {
      const models = await adapter.listModels(PROVIDER_ID)
      expect(models).toHaveLength(1)
      expect(models[0]?.id).toBe('gpt-6.3-astra')
      expect(rpcPool.version).toBe('0.177.4-fake')

      const step1Chunks: StreamChunk[] = []
      const msgs = [
        { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Please USE_TOOL' }] },
      ] as unknown as RequestMessage[]
      for await (const c of adapter.stream({
        provider: PROVIDER_ID,
        model: 'gpt-6.3-astra',
        sessionId: 'ses-1' as never,
        messages: msgs,
      })) {
        step1Chunks.push(c)
      }

      const toolEnd = step1Chunks.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
      expect(toolEnd).toBeDefined()
      expect(toolEnd && toolEnd.type === 'block-end' && toolEnd.block.type === 'tool-call' ? toolEnd.block.name : '').toBe(TOOL_NAME)
      const callId = toolEnd && toolEnd.type === 'block-end' && toolEnd.block.type === 'tool-call' ? toolEnd.block.id : ''

      const toolResult = await mgr.waitForTool({
        callId,
        sessionId: 'ses-1',
        signal: new AbortController().signal,
      } as never)
      expect(approvalCalls).toHaveLength(1)
      expect(toolResult.failed).toBe(false)
      expect(toolResult.text).toContain('hello')

      const step2Chunks: StreamChunk[] = []
      for await (const c of adapter.stream({
        provider: PROVIDER_ID,
        model: 'gpt-6.3-astra',
        sessionId: 'ses-1' as never,
        messages: msgs,
      })) {
        step2Chunks.push(c)
      }
      const textChunk = step2Chunks.find((c) => c.type === 'block-end' && c.block.type === 'text')
      expect(textChunk && textChunk.type === 'block-end' && textChunk.block.type === 'text' ? textChunk.block.text : '').toBe('Done: accept')
      const usageChunk = step2Chunks.find((c) => c.type === 'usage')
      expect(usageChunk && usageChunk.type === 'usage' ? usageChunk.usage : null).toEqual({
        inputTokens: 300,
        outputTokens: 100,
        totalTokens: 600,
        cacheReadTokens: 200,
        reasoningTokens: 20,
      })

      const auxChunks: StreamChunk[] = []
      for await (const c of adapter.stream({
        provider: PROVIDER_ID,
        model: 'gpt-6.3-astra',
        purpose: 'session-title' as never,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize title' }] }],
      })) {
        auxChunks.push(c)
      }
      const auxText = auxChunks.find((c) => c.type === 'block-end' && c.block.type === 'text')
      expect(auxText && auxText.type === 'block-end' && auxText.block.type === 'text' ? auxText.block.text : '').toBe('Generated Title')
    } finally {
      mgr.disposeAll()
      await rpcPool.disposeAll()
    }
  })

  it('transparently fails over on RATE_LIMIT with context handoff, and halts failover on TOS violation', async () => {
    const dir = await makeTmp()
    const { pool, rpcPool, quotaService, mgr, adapter } = await createFakeHarness(dir)

    try {
      const backup = await pool.createSandboxAccount({ alias: '备用号B' })
      await quotaService.refreshAll(true)
      expect(pool.get(PRIMARY_ACCOUNT_ID)?.account.authenticated).toBe(true)
      expect(pool.get(backup.id)?.account.authenticated).toBe(true)

      // Turn with prior history on primary -> primary hits RATE_LIMIT -> seamlessly migrates to backup with history excerpt!
      const historyMsgs = [
        { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Previous question about Redis' }] },
        {
          id: 'a1',
          role: 'assistant',
          source: { provider: PROVIDER_ID, replayState: { response: { threadId: 'thr_main_primary-home', accountId: PRIMARY_ACCOUNT_ID } } },
          content: [{ type: 'text', text: 'Previous answer about Redis' }],
        },
        { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Please TRIGGER_RATE_LIMIT now' }] },
      ] as unknown as RequestMessage[]

      const chunks: StreamChunk[] = []
      for await (const c of adapter.stream({
        provider: PROVIDER_ID,
        model: 'gpt-6.3-astra',
        sessionId: 'ses-failover' as never,
        messages: historyMsgs,
      })) {
        chunks.push(c)
      }

      const textBlock = chunks.find((c) => c.type === 'block-end' && c.block.type === 'text')
      const replyText = textBlock && textBlock.type === 'block-end' && textBlock.block.type === 'text' ? textBlock.block.text : ''
      // Backup sandbox answered AND received the prior Redis conversation excerpt!
      expect(replyText).toContain(`[${backup.id}]`)
      expect(replyText).toContain('Previous question about Redis')
      expect(replyText).toContain('TRIGGER_RATE_LIMIT')
      // Primary is now cooled down and active switched to backup
      expect(pool.activeAccountId).toBe(backup.id)
      expect(pool.get(PRIMARY_ACCOUNT_ID)?.cooldownKind).toBe('rate_limit')

      // Now clear cooldown, set primary active again, and test TOS circuit breaker (must NOT failover!)
      await pool.clearCooldown(PRIMARY_ACCOUNT_ID)
      await pool.setActiveAccount(PRIMARY_ACCOUNT_ID)
      const tosMsgs = [
        { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TRIGGER_TOS' }] },
      ] as unknown as RequestMessage[]

      await expect(async () => {
        for await (const _ of adapter.stream({
          provider: PROVIDER_ID,
          model: 'gpt-6.3-astra',
          sessionId: 'ses-tos' as never,
          messages: tosMsgs,
        })) {
          // consume
        }
      }).rejects.toThrow('风控/封禁熔断')

      expect(pool.get(PRIMARY_ACCOUNT_ID)?.tosQuarantined).toBe(true)
      // Must NOT have failed over to backup
      expect(pool.activeAccountId).toBe(PRIMARY_ACCOUNT_ID)
    } finally {
      mgr.disposeAll()
      await rpcPool.disposeAll()
    }
  })

  it('completes device-code login flow via account/login/completed notification and updates account identity', async () => {
    const dir = await makeTmp()
    const { pool, rpcPool, loginMgr, mgr } = await createFakeHarness(dir)

    try {
      const acc = await pool.createSandboxAccount({ alias: '新设备码号' })
      const login = await loginMgr.startDeviceCodeLogin(acc.id)
      expect(login.mode).toBe('device')
      expect(login.status).toBe('pending')
      expect(login.userCode).toBe('ABCD-1234')
      expect(login.verificationUrl).toContain('auth.openai.com/codex/device')

      // Wait briefly for fake server's account/login/completed notification + post-login refresh
      await new Promise((r) => setTimeout(r, 150))
      const settled = loginMgr.getStatus(acc.id)
      expect(settled?.status).toBe('completed')
      expect(pool.get(acc.id)?.account.authenticated).toBe(true)
      expect(pool.get(acc.id)?.account.emailMasked).toBe('ne***r@openai.com')
    } finally {
      await loginMgr.dispose()
      mgr.disposeAll()
      await rpcPool.disposeAll()
    }
  })

  it('enforces DSH connection trust checks on HTTP routes and supports Phase 2 pool routes & /codex commands', async () => {
    let registeredHandler!: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
    let activeId = PRIMARY_ACCOUNT_ID

    const makeFakeStatus = () =>
      ({
        pluginVersion: '0.2.0',
        providerId: PROVIDER_ID,
        health: 'ready',
        healthReason: null,
        config: defaultRuntimeConfig(),
        account: { authenticated: true, type: 'chatgpt', emailMasked: 'al***e@openai.com', planType: 'plus', workspaceName: null, codexHome: '/tmp/.codex', error: null },
        quota: { fetchedAtMs: Date.now(), source: 'rpc', fiveHours: { remainingPercent: 80, usedPercent: 20, windowMinutes: 300, resetsAtSec: null }, weekly: null, credits: null, planType: 'plus', ordinaryUsageAllowed: true, rateLimitReached: false, error: null },
        pool: {
          activeAccountId: activeId,
          predictedNextAccountId: activeId,
          policy: 'manual_order',
          autoFailover: true,
          totalCount: 2,
          enabledCount: 2,
          healthyCount: 2,
          accounts: [
            { id: PRIMARY_ACCOUNT_ID, alias: '主账号', isPrimary: true, managedSandbox: false, codexHome: '/tmp/p', proxyUrl: '', enabled: true, order: 0, isActive: activeId === PRIMARY_ACCOUNT_ID, isPredictedNext: true, account: { authenticated: true, type: 'chatgpt', emailMasked: 'al***e@openai.com', planType: 'plus', workspaceName: null, codexHome: '/tmp/p', error: null }, quota: { fetchedAtMs: 1, source: 'rpc', fiveHours: { remainingPercent: 80, usedPercent: 20, windowMinutes: 300, resetsAtSec: null }, weekly: null, credits: null, planType: 'plus', ordinaryUsageAllowed: true, rateLimitReached: false, error: null }, cooldownUntilMs: null, cooldownReason: null, cooldownKind: null, authRequired: false, tosQuarantined: false, stats: { requests: 1, failures: 0, lastUsedAtMs: 1, lastSuccessAtMs: 1 }, runtime: { running: true, pid: 123, activeSessions: 0, lastError: null } },
            { id: 'acc_2', alias: '备用号', isPrimary: false, managedSandbox: true, codexHome: '/tmp/2', proxyUrl: '', enabled: true, order: 1, isActive: activeId === 'acc_2', isPredictedNext: false, account: { authenticated: true, type: 'apiKey', emailMasked: null, planType: 'API Key', workspaceName: null, codexHome: '/tmp/2', error: null }, quota: { fetchedAtMs: 1, source: 'none', fiveHours: null, weekly: null, credits: null, planType: 'API Key', ordinaryUsageAllowed: true, rateLimitReached: false, error: null }, cooldownUntilMs: null, cooldownReason: null, cooldownKind: null, authRequired: false, tosQuarantined: false, stats: { requests: 0, failures: 0, lastUsedAtMs: null, lastSuccessAtMs: null }, runtime: { running: false, pid: null, activeSessions: 0, lastError: null } },
          ],
          lastFailover: null,
        },
        activeLogins: [],
        models: [],
        runtime: { transport: 'app-server', running: true, pid: 123, version: '0.177.4', codexBin: 'codex', codexHome: '/tmp/p', startedAtMs: 1, activeSessions: 0, lastError: null, processes: [] },
        ecosystem: null,
      }) as never

    registerHttpRoutes(
      {
        register(route) {
          registeredHandler = route.handler
          return () => {}
        },
      },
      {
        requestRejection(req) {
          return req.headers['x-denied'] ? 401 : undefined
        },
      },
      {
        getStatus: async () => makeFakeStatus(),
        refreshQuota: async () => makeFakeStatus(),
        refreshModels: async () => makeFakeStatus(),
        refreshEcosystem: async () => ({ fetchedAtMs: 1, mcpServers: [], skills: [], plugins: [], error: null }),
        syncEcosystem: async () => ({
          sync: { syncedAtMs: 1, sourceHome: '/tmp/p', targetCount: 1, syncedCount: 1, skillsCopied: 2, pluginsCopied: 0, configCopied: true, details: [] },
          status: makeFakeStatus(),
        }),
        updateConfig: async () => ({ config: defaultRuntimeConfig(), status: makeFakeStatus() }),
        restartRuntime: async () => makeFakeStatus(),
        getSessionStats: () => ({ sessionId: 's', accountId: PRIMARY_ACCOUNT_ID, threadId: null, model: null, effort: null, running: false, threadTotalTokens: null, lastUsage: null }),
        clearSessionBinding: () => {},
        addAccount: async () => ({ accountId: 'acc_3', status: makeFakeStatus() }),
        startAccountLogin: async () => ({ status: makeFakeStatus() }),
        cancelAccountLogin: async () => makeFakeStatus(),
        getAccountLoginStatus: () => ({ login: null }),
        logoutAccount: async () => makeFakeStatus(),
        setActiveAccount: async (id) => {
          activeId = id
          return makeFakeStatus()
        },
        updateAccount: async () => makeFakeStatus(),
        reorderAccounts: async () => makeFakeStatus(),
        removeAccount: async () => makeFakeStatus(),
        clearAccountCooldown: async () => makeFakeStatus(),
      },
    )

    const callRoute = async (method: string, path: string, headers: Record<string, string> = {}, bodyObj?: unknown) => {
      const stream = Readable.from(bodyObj !== undefined ? [JSON.stringify(bodyObj)] : [])
      const req = Object.assign(stream, {
        method,
        url: `${ROUTE_PREFIX}${path}`,
        headers,
      }) as unknown as IncomingMessage
      let statusCode = 0
      let body = ''
      const res = {
        writeHead(code: number) {
          statusCode = code
        },
        end(data?: string) {
          body = data ?? ''
        },
      } as unknown as ServerResponse
      await registeredHandler(req, res)
      return { statusCode, json: JSON.parse(body) as Record<string, unknown> }
    }

    expect((await callRoute('GET', '/status', { 'x-denied': '1' })).statusCode).toBe(401)
    expect((await callRoute('GET', '/status')).statusCode).toBe(200)
    expect((await callRoute('POST', '/accounts/use', {}, { accountId: 'acc_2' })).statusCode).toBe(200)
    expect(activeId).toBe('acc_2')
    expect((await callRoute('POST', '/ecosystem/sync', {}, {})).statusCode).toBe(200)
    expect((await callRoute('GET', '/nonexistent')).statusCode).toBe(404)

    // Test /codex pool & /codex use slash commands
    const cmd = createCodexCommand({
      getSessionStats: (sessionId) => ({
        sessionId, accountId: PRIMARY_ACCOUNT_ID, threadId: 'thread', model: 'gpt-6.3-astra',
        effort: null, running: false, threadTotalTokens: 3929854,
        lastUsage: {
          inputTokens: 376, cacheReadTokens: 106551, cacheWriteTokens: 0, outputTokens: 188,
          reasoningTokens: 0, totalTokens: 107115, contextWindow: 258400,
        },
      }),
      getStatus: async () => makeFakeStatus(),
      refreshQuota: async () => makeFakeStatus(),
      refreshModels: async () => makeFakeStatus(),
      refreshEcosystem: async () => makeFakeStatus(),
      syncEcosystem: async () => ({
        sync: { syncedAtMs: 1, sourceHome: '/tmp/p', targetCount: 1, syncedCount: 1, skillsCopied: 2, pluginsCopied: 0, configCopied: true, details: [] },
        status: makeFakeStatus(),
      }),
      updateConfig: async () => makeFakeStatus(),
      restartRuntime: async () => makeFakeStatus(),
      clearSessionBinding: () => {},
      resolveAccountId: (ref) => (ref === '#1' ? PRIMARY_ACCOUNT_ID : ref === '备用号' ? 'acc_2' : undefined),
      setActiveAccount: async (id) => {
        activeId = id
        return makeFakeStatus()
      },
      addSandboxAndStartDeviceLogin: async () => ({
        accountId: 'acc_new',
        alias: '新号',
        login: { accountId: 'acc_new', loginId: 'l1', mode: 'device', status: 'pending', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'WXYZ-9999', startedAtMs: 1 },
      }),
      startDeviceLogin: async () => ({ accountId: PRIMARY_ACCOUNT_ID, loginId: 'l2', mode: 'device', status: 'pending', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'CODE-1234', startedAtMs: 1 }),
      getLoginStatus: () => null,
      cancelLogin: async () => makeFakeStatus(),
      updateAccount: async () => makeFakeStatus(),
      removeAccount: async () => makeFakeStatus(),
      clearCooldown: async () => makeFakeStatus(),
    })

    const report = await cmd.handler({ rawInput: 'usage', sessionId: 'session' })
    expect(report.text).toContain('107,115')
    expect(report.text).toContain('41.5%')
    expect(report.text).toContain('3,929,854')
    const poolOut = await cmd.handler({ rawInput: 'pool' })
    expect(poolOut.kind).toBe('text')
    expect(poolOut.text).toContain('Codex 多账号池')
    expect(poolOut.text).toContain('主账号')
    expect(poolOut.text).toContain('备用号')

    const useOut = await cmd.handler({ rawInput: 'use #1' })
    expect(useOut.kind).toBe('text')
    expect(activeId).toBe(PRIMARY_ACCOUNT_ID)

    const addOut = await cmd.handler({ rawInput: 'add-account 测试号' })
    expect(addOut.kind).toBe('text')
    expect(addOut.text).toContain('WXYZ-9999')
  })
})
