# dsh-codex-link

**DeepSeek Harness × OpenAI Codex CLI** — 多账号 `CODEX_HOME` 沙箱池化 + 原生 `codex app-server` 持久化桥接插件（对标 `dsh-agy-link` 功能与视觉风格）。

## 核心特性（一期 + 二期多账号池化）

- **多账号 `CODEX_HOME` 隔离沙箱池**：主账号零迁移沿用宿主登录态，备用账号独立隔离在 `$DSH_HOME/codex-link/accounts/<id>`（`accounts.json` + `.last-good` 原子持久化与自愈备份），支持按账号绑定独立 HTTP/SOCKS5 代理、编辑别名、上下调序、启停与安全删除。
- **多种一键登录 / 导入方式**：
  - **设备码登录 (`chatgptDeviceCode`)**：非常适合 NAS / 无头服务器与远程 Web GUI，展示点击链接与一键复制设备码，自动轮询并监听 `account/login/completed` 实时完成授权；
  - **本机浏览器 OAuth (`chatgpt`)**；
  - **OpenAI API Key 凭证**；
  - **粘贴 `auth.json`（`0600` 原子写入 + `.bak` 备份）或只读关联本机已有 `CODEX_HOME` 目录**。
- **配额感知调度 & 无缝自动切号**：
  - 支持 **手动顺次 (`manual_order`) / 高额度优先 (`highest_quota`) / 快重置优先 (`expiry_first`) / 均衡轮询 (`round_robin`)** 四种调度策略，以及低额度提前切号阈值与 API Key 兜底策略；
  - 回合前命中限流或登录态失效时自动冷却当前账号、**携带 DSH 对话历史摘录无缝切号重试**；遇风控/封禁 (`TOS`) 立即熔断隔离并停止切号，防止连坐；网络代理抖动不会误标需要重登。
- **多账号定制生态白名单同步**：一键或自动将主账号 `config.toml`、用户 `skills/` 与 `plugins/` 同步至隔离沙箱，严格排除 `auth.json`、Token、私钥、`.env` 与 SQLite 数据库。
- **原生 `/model` 融合 & 精确 Token/上下文计量**：注册标准提供方 `Codex (codex CLI)`，真实读取 `models_cache.json` 窗口大小与 `thread/tokenUsage/updated` 单次请求用量，点亮 `tok/s`、缓存命中率与上下文进度条。
- **Antigravity 同款 4 标签控制台 & 顶栏徽标**：共享弹窗与设置页，实时显示活跃账号别名、号池计数与 5h/周配额，提供精细化 `codex_tool` 工具卡片与完整 `/codex` 斜杠命令族。
- **与 `dsh-ccgui` / `dsh-agy-link` 零冲突共存**：独立提供方 ID（`codex-link`）、独立工具名（`codex_tool`）、独立路由前缀（`/plugins/codex-link`）与独立 `cl-` CSS 命名空间。

## 开发与校验

```bash
npm run typecheck
npm run build
npm test
```

## 0.2.3 修正相对文件链接

新建和恢复 Codex 线程时使用 DSH 的会话工作区，确保输出文件和聊天链接相对于同一目录解析。修复快速退出时异步注册已关闭服务的问题。

## 0.2.2 防止恢复会话时误触发压缩

- 恢复会话时过滤上一轮回放的用量事件。按通知顺序处理工具调用和用量，在每个 DSH 步骤结束时最多上报一次当前回合最后一次请求的 `last`。压缩阈值和正常压缩逻辑保持不变。
- 在对话里输入 `/codex usage` 可查看最近一次请求的输入和输出、有效窗口、Codex 线程累计用量。也可以在会话接口 `GET /plugins/codex-link/session?id=<sessionId>` 查看 `lastUsage` 和 `threadTotalTokens`。本次插件启动后尚未收到报告时显示暂无数据。
- DSH 以同一份用量计算上下文和消耗。一个步骤含多次模型请求时，DSH 合计可能比 Codex 线程累计值少。窗口进度还会计入最近一次请求之后的消息变化，可能略有差异。exec 恢复线程时如果只有累计值，则保留该值供查询，由 DSH 估算上下文。
- 升级保留已有历史记录、账号设置和会话绑定。旧版已写入的异常合计和历史摘要不回写。收到新的有效用量后，当前上下文占用会更新。

## 0.2.1 上下文窗口

在「模型与上下文」或 `/codex models` 查看窗口。每个值以 token 计，1K 表示 1,000。

- **API 上限** 取自 [OpenAI 模型文档](https://developers.openai.com/api/docs/models)，仅供参考。已核对的型号列在 `src/common/context.ts`，未收录的型号显示 —。
- **默认窗口** 和 **Codex 上限** 分别来自目录账号的 `models_cache.json` 中的 `context_window` 和 `max_context_window`。
- **预计有效** 取所选窗口乘以 `effective_context_window_percent`。例如 272K × 95% = 258.4K，872K × 95% = 828.4K。未提供比例时不作估算。
- **最近回报** 来自本次插件运行期间对应账号目录、模型和请求窗口的最近一次 `thread/tokenUsage/updated`。切回原设置可看到此前的回报。没有回报时显示 —。该值不代表剩余 token，也不保证服务端接受对应长度的输入。

默认模式保留已有 Codex 设置，包括用户自行配置的值。选择扩展后，插件在新建或恢复线程时读取实际使用账号的缓存，只有确认上限更大时才传入 [model_context_window](https://developers.openai.com/codex/config-reference)。不修改全局 config.toml。已加载的线程可能继续使用原设置，建议新建对话核对最近回报。exec 模式按调用传参，若无窗口回报则只显示估算。

## 本机升级与回滚（0.2.2 → 0.2.3）

在修复包目录运行 `node install-context-fix.cjs --check` 可以检查原版本及写入权限。运行 `node install-context-fix.cjs` 备份、升级本机源码和 dist。默认目标为你的 DSH 插件目录下的 `dsh-codex-link`。全新安装请运行 `dsh plugin --profile web add github:kuangzihao-coder/dsh-codex-link`。原文件有额外改动时脚本停止。回滚时在同一修复包目录运行 `node install-context-fix.cjs --rollback`。升级或回滚后重启 DeepSeek Harness 并刷新浏览器，操作前请等正在执行的任务结束。
