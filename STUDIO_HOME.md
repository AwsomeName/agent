---
schema: studio-home/v2
project: cclink-agent
repo: AwsomeName/agent
kind: tool
updated: 2027-01-02
reviewed: 2026-12-28
phase: 测试
dev: 0.9.0-beta.1
---

# CCLink Agent

CCLink Agent 在用户控制的主机上运行，让已授权的客户端访问项目、继续编程会话、审批工具请求、查看文件和操作终端。

## 项目概览

- 目标用户：需要从客户端操作远程开发机的用户
- 当前重点：验证 Studio 持久终端在真实客户端断线后的续接、降级提示和 Linux arm64 兼容性。
- 统计范围：主机端工程验证。设备实装、真人验收和客户端版本分别核实。
- 精选：AG-001 AG-006 AG-011 AG-016 AG-017 AG-021
- 测试版：[chatcc-agent 0.9.0-beta.1](package.json) · npm `next` · [Shared CodexHost threads](CODEXHOST_THREADS.md)
- 稳定版：chatcc-agent 0.8.63 对应 [v0.8.63](https://github.com/AwsomeName/agent/tree/v0.8.63)。已在 [npm](https://www.npmjs.com/package/chatcc-agent/v/0.8.63) 发布，gitHead 对应 [f1f3f6c](https://github.com/AwsomeName/agent/commit/f1f3f6ccc5b5177d72df480c7fd14267dcbab57d)。
- 源码：[AwsomeName/agent](https://github.com/AwsomeName/agent) · codexhost-threads · MIT

## 研发进度

| ID | 工作项 | 类别 | 优先级 | 状态 | 下一步 | 依据 |
| --- | --- | --- | --- | --- | --- | --- |
| AG-001 | 核对隔离回归覆盖范围 | 工作 | P0 | 已验证 | 固定提交、文件名和用例名，后续复跑对比退出码 | [隔离回归](scripts/test-isolated.js) |
| AG-002 | 包版本、锁文件及打包内容预演 | 工作 | P1 | 已验证 | 另验真实安装与升级，见 AG-017 | [package.json](package.json) |
| AG-003 | 配对、设备同步及远程会话契约 | 工作 | P1 | 已验证 | 按 AG-018 补真实设备流程 | [remote-workspace-session.test.js](test/remote-workspace-session.test.js) |
| AG-004 | 运行时预检、协议回放与权限映射 | 工作 | P1 | 已验证 | 按 AG-019 验证真实登录、审批与恢复 | [runtime-registry-integration.test.js](test/runtime-registry-integration.test.js) |
| AG-005 | Studio 文件访问边界与 Markdown 冲突保护 | 工作 | P1 | 已验证 | 按 AG-020 补多端文件操作 | [cclink-studio-remote.test.js](test/cclink-studio-remote.test.js) |
| AG-006 | 可选 PTY 隔离、降级与交互用例 | 工作 | P1 | 已验证 | 按 AG-016 补用户侧安装与迁移 | [external-node-pty-upgrade.test.js](test/external-node-pty-upgrade.test.js) |
| AG-007 | 用量采集、持久化与增量读取 | 工作 | P1 | 已验证 | 按 AG-014 检查负载及客户端重连 | [usage-integration.test.js](test/usage-integration.test.js) |
| AG-008 | 命令行诊断、支持包与内置技能测试 | 工作 | P2 | 已验证 | 升级时复核脱敏及技能覆盖保护 | [support-bundle-cli.test.js](test/support-bundle-cli.test.js) |
| AG-010 | Claude CLI 与文件变更职责拆分 | 工作 | P0 | 已验证 | 保持流式控制、长任务提醒、原子发布与异常恢复测试 | [流式基线](test/claude-bridge-stream.test.js) |
| AG-011 | 消除测试结束后的写入重试 | 问题 | P0 | 已验证 | 继续监控隔离回归的退出码和结束后日志 | [测试收尾](test/session-store.test.js) |
| AG-012 | 回放字节边界与工作进程计时 | 问题 | P0 | 已验证 | 保留长短路径、精确字节和排队超时测试 | [回放验证](test/workspace-pty-manager.test.js) |
| AG-013 | 最低 Node.js 版本兼容 | 问题 | P1 | 待核实 | 已替换用量与文件状态存储中的 .at()，待在 Node 16.0.0 上实测 | [file-mutation-state-store.js](src/file-mutation-state-store.js) |
| AG-014 | 用量账本并发、重放与游标 | 工作 | P1 | 已验证 | 另验 Studio 实机重连与长历史内存 | [负载验证](test/usage-store-performance.test.js) |
| AG-015 | 按 Agent 查询本地订阅提示 | 工作 | P1 | 已验证 | 核对客户端未知、超时和不支持提示 | [查询验证](test/subscription-probe.test.js) |
| AG-016 | 远程项目 Terminal 分发与启用 | 工作 | P1 | 待验收 | 已提供随包模块、外部回退与 Studio 持久终端。待实测 Linux arm64 和客户端重连 | [方案与验收](PTY_TERMINAL_PLAN.md) |
| AG-017 | 跨平台安装、诊断、配对与升级 | 工作 | P1 | 待核实 | 在 macOS、Linux、WSL 2 和原生 Windows 有限模式实测，覆盖无 PTY 和 Linux 编译 | [平台限制](README.md) |
| AG-018 | 移动端配对和会话验收 | 工作 | P1 | 待核实 | 记录客户端及运行时版本，实测新增设备、对话、长任务提醒与停止、重启恢复和解除配对 | [设备验收计划](PROJECT_ASSESSMENT.md) |
| AG-019 | 运行时与沙箱实机验收 | 工作 | P1 | 待核实 | 验证 SDK 缺失回退、Codex 失败提示与隔离边界、ACP 单次允许和拒绝及恢复失败 | [权限约定](src/runtime-permission-profile.js) |
| AG-020 | 文件浏览与变更联调 | 工作 | P1 | 待核实 | 验目录、读取、搜索、传输、冲突和越界拒绝，区分平台限制 | [文件路由](src/file-mutation-route.js) |
| AG-021 | 核对发布历史与实际部署 | 工作 | P1 | 待核实 | 按主机核对安装、升级与实际运行版本，区分客户端覆盖范围 | [版本说明](README.md) |
| AG-022 | Android 与 iOS 手机支持（期望） | 工作 | P2 | 待核实 | 按平台核对既有 App 能力和远程项目缺口，分别留存真机结果 | [原备忘、会话兼容](test/remote-workspace-session.test.js) |
| AG-023 | 开放第三方接入协议（期望） | 工作 | P2 | 待核实 | 评估协议范围、鉴权、能力发现、版本兼容与最小客户端示例 | [原备忘、协议实现](src/remote-protocol.js) |
| AG-024 | CodexHost 可选 HTTP 适配器 | 工作 | P2 | 待验收 | 已修复真机发现路径与立即停止时序，待客户端端到端验收 | [接入说明](CODEXHOST.md) |

## 功能清单

| 功能 | 用户要做的事 | 验收方式 | 关联 |
| --- | --- | --- | --- |
| 安装、配对与设备管理 | 安装 Agent 并管理配对设备 | 用 `chatcc pair` 配对后单独启动，检查 `status` 和 `ping`。增加第二台设备，在 App 解除其中一台后验证访问失效 | AG-003 AG-017 AG-018 |
| 远程对话与会话恢复 | 在同一工作区继续编程 | 默认 Claude Code。创建远程项目会话，确认工作区一致、流式输出连续、显式停止生效、重启后可恢复。检查旧版移动端兼容 | AG-003 AG-004 AG-018 AG-022 |
| 选择运行时和审批 | 按运行时授权工具 | 用 `chatcc runtimes` 检查预检，按会话选择可用的 Codex 或 ACP Beta。分别试单次放行、拒绝和不支持恢复的情况 | AG-004 AG-019 |
| 文件与 Markdown | 浏览、编辑和处理保存冲突 | 在授权目录浏览、搜索、读取和修改测试文件。外部编辑后保存应报告冲突，越界写入应失败。原生 Windows 仅验支持的浏览功能 | AG-005 AG-020 |
| 终端 | 启动交互式 shell 并在断线后续接 | 在干净前缀安装打包产物，用 `chatcc doctor pty` 检查来源。分别验证随包 PTY、仅外部模式及两者均不可用时的单次命令。交互覆盖输入、调整大小、中断、重连和关闭。原生 Windows 无终端 | AG-006 AG-012 AG-016 |
| 查看模型用量 | 按游标查看可观测用量 | 用 `chatcc usage health`、`chatcc usage sync --limit 20` 检查账本与分页。核对断线重拉不重复计数。缺失值保留为空，费用与订阅另行核实 | AG-007 AG-014 AG-015 |
| 运维与技能 | 检查主机状态与技能 | 用 `chatcc sessions`、`chatcc env`、`chatcc logs`、`chatcc support-bundle` 排查故障，分享前复查脱敏。用 `chatcc skill list` 和 `chatcc skill doctor grill-me` 核对技能 | AG-008 AG-017 |

## 研发动态

### 进展

| 日期 | 进展 | 依据 |
| --- | --- | --- |
| 2026-12-21 | 0.8.51 隔离回归出现退出异常，完整记录保留在历史报告中。 | [回归记录](P0_REGRESSION.md) |
| 2026-12-27 | 0.8.61 随包提供四种 Unix 预编译文件。Studio 可发现能力、打开独立终端、按游标重连并续租。 | [终端契约与验证](PTY_TERMINAL_PLAN.md) |
| 2026-12-28 | 0.8.62 整合 Claude 与文件模块拆分、回放和用量验证、订阅查询与可选 CodexHost。 | [工程说明](README.md) |
| 2026-12-28 | 0.8.63 优先读取 CodexHost 顶层 Web 就绪记录，兼容旧路径。立即停止时仅对原线程、原轮次有限重试。 | [接入说明](CODEXHOST.md) |
| 2027-01-02 | 0.9.0-beta.1 adds `codexhost_threads_v1` for paired devices to browse and continue shared project threads. This feature requires CodexHost running on the Agent machine. Existing sessions, chat, files and terminals remain available. | [Thread protocol](CODEXHOST_THREADS.md) |

**0.9.0-beta.1 limitations** — Thread messages support text only. Commands already started by Codex may run to completion after an interrupt. Testing on physical mobile devices and live conversations with CodexHost 0.71 are still pending.

### 发布

| 日期 | 渠道 | 版本 | 事件 | 依据 |
| --- | --- | --- | --- | --- |
| 2026-12-24 | npm | 0.8.60 | 已上线 | [npm 版本](https://www.npmjs.com/package/chatcc-agent/v/0.8.60) |
| 2026-12-28 | npm | 0.8.61 | 已上线 | [发布工作流](https://github.com/AwsomeName/agent/actions/runs/52133790243) |
| 2026-12-28 | npm | 0.8.62 | 已上线 | [发布工作流](https://github.com/AwsomeName/agent/actions/runs/52178405713) |
| 2026-12-28 | npm | 0.8.63 | 已上线 | [发布工作流](https://github.com/AwsomeName/agent/actions/runs/52284043937) |

## 技术架构

- 主机运行 Node.js 与 CommonJS。依赖和命令入口见 [package.json](package.json)，锁定版本见 [npm-shrinkwrap.json](npm-shrinkwrap.json)。[CI](https://github.com/AwsomeName/agent/blob/v0.8.63/.github/workflows/ci.yml) 在 Ubuntu 配置 Node.js 16、20、22。

- **启动与接入**。[CLI](src/cli.js) 分发用量和[守护进程命令](src/daemon.js)。[主进程](src/index.js) 组合 IM、加密传输、运行时、文件和终端服务。[消息目录](src/agent-message-catalog.js) 与[路由](src/agent-message-router.js) 对接移动端
- **Studio 远程项目**。[远程服务](src/cclink-studio-remote.js) 通过 `/cclink-studio/v1` 提供能力、协议检查、文件、终端命令、运行时会话和用量接口。[持久终端](PTY_TERMINAL_PLAN.md) 使用 `terminal:pty` 和 `/terminal/pty/*`，独立终端的 `session_id = terminal_id`。通过 `terminal_capability` 和 `pty_api` 发现端点，按客户端隔离，通过 SSE 实时输出并支持 `after_seq` 重放。[文件测试](test/cclink-studio-remote.test.js) 覆盖路径与权限，[终端测试](test/cclink-studio-remote-pty.test.js) 覆盖交互、重连、隔离及回收
- **运行时与会话**。[注册表](src/runtime-registry.js) 负责发现与预检，[桥接层](src/runtime-bridge.js) 按会话路由到 [Claude](src/runtimes/claude-code.js)、[Codex](src/codex-bridge.js) 或 [ACP](src/acp-bridge.js)。[会话存储](src/session-store.js) 负责写入和重试。ACP 需 Node.js 18 或更高版本，目录项需单独安装、登录与预检
- **文件访问**。[文件服务](src/file-service.js) 负责目录和检索，[Markdown 服务](src/markdown-file-service.js) 处理保存冲突。[执行器](src/file-mutation-executor.js) 和[状态存储](src/file-mutation-state-store.js) 分离变更执行与恢复
- **Terminal**。[命令桥接](src/terminal-bridge.js) 与[工作区 PTY](src/workspace-pty-manager.js) 分开。[探测](src/terminal-capabilities.js) 优先使用[随包 1.2.0-beta.15](src/bundled-node-pty.js)，加载、macOS 助手检查或真实启动失败后，对同一 npm 前缀下的[独立 1.1.0](src/external-node-pty.js) 重做全部检查。Studio 远程复用工作区 PTY 管理器，保留单次命令接口
- **用量**。[采集器](src/usage-collector.js) 接收 Claude CLI、SDK 及 Codex 可观测用量，[账本](src/usage-store.js) 以 JSONL 追加修订，按所有者和游标同步。IM 走 `usage_sync_request` 与 `usage_health_request`，HTTP 的 `/usage/sync` 和 `/usage/health` 需 `usage:read`
- **订阅**。`chatcc usage subscriptions [--runtime ID] [--json]`、`GET /cclink-studio/v1/usage/subscriptions`（`usage:read`）和 IM `usage_subscriptions_request` / `usage_subscriptions_response` 返回 v1 订阅提示。Claude 与 Codex 只查本地缓存，未知计划为 null，ACP 和 CodexHost 不支持。独立于用量账本。[来源与限制](SECURITY.md)
- **CodexHost**。[可选适配器](src/runtimes/codexhost.js) 只连回环地址。Web 4400 通过 `CHATCC_CODEXHOST_WEB_URL`、`CHATCC_CODEXHOST_WEB_TOKEN` 配置增量回复、提问和单次审批。External 4398 通过 `CHATCC_CODEXHOST_EXTERNAL_URL`、`CHATCC_CODEXHOST_EXTERNAL_TOKEN` 配置整轮回复和提问，无流式与审批。两端可恢复和停止。IM 只传本轮文本与受限交互，文件和终端仍由 Agent 提供。[桥接验证](test/codexhost-bridge.test.js)

## 质量与风险

### 测试

| 日期 | ID | 结果 | 范围与结论 | 依据 |
| --- | --- | --- | --- | --- |
| 2026-12-21 | AG-011 | 未通过 | 0.8.51 · 两轮回归出现测试结束后日志和退出异常。 | [回归记录](P0_REGRESSION.md) |
| 2026-12-27 | AG-001 | 未通过 | 0.8.61 初跑 1,928 条通过、3 条跳过，探测晚于 Jest 环境销毁，退出 1。 | [运行时测试](test/runtime-registry-hot-path.test.js) |
| 2026-12-27 | AG-001 | 通过 | 0.8.61 · macOS arm64 · Node 20.20.2，npm run prepublishOnly 复测 115 个套件、1,931 条全过，退出 0。 | [验证依据](scripts/test-isolated.js) |
| 2026-12-27 | AG-002 | 通过 | 版本与两份锁文件一致，打包清单含四份预编译模块与两份 macOS 助手。 | [验证依据](test/npm-package.test.js) |
| 2026-12-27 | AG-003 | 通过 | 配对、设备授权与会话回归。 | [验证依据](test/remote-workspace-session.test.js) |
| 2026-12-27 | AG-004 | 通过 | 运行时预检及协议回放。 | [验证依据](test/runtime-registry-integration.test.js) |
| 2026-12-27 | AG-005 | 通过 | Studio 文件路径与权限边界。 | [验证依据](test/cclink-studio-remote.test.js) |
| 2026-12-27 | AG-006 | 通过 | 随包探测、外部回退及无 PTY 降级。 | [验证依据](test/bundled-node-pty.test.js) |
| 2026-12-27 | AG-007 | 通过 | 用量持久化与增量同步。 | [验证依据](test/usage-integration.test.js) |
| 2026-12-27 | AG-008 | 通过 | 命令行诊断与支持包。 | [验证依据](test/support-bundle-cli.test.js) |
| 2026-12-27 | AG-011 | 通过 | 会话存储测试收尾后整轮退出 0。 | [验证依据](test/session-store-durability.test.js) |
| 2026-12-27 | AG-016 | 通过 | 服务端 HTTP 与 SSE，真实交互、重放、隔离和关闭。客户端待验。 | [验证依据](test/cclink-studio-remote-pty.test.js) |
| 2026-12-27 | AG-016 | 通过 | 随包模块此前已验证 macOS arm64 Node 18/20/22/24 和 Linux x64 Node 16/18/20。Linux arm64 待实测，glibc 2.28 为符号下限。 | [平台验证](PTY_TERMINAL_PLAN.md) |
| 2026-12-27 | AG-002 | 未通过 | 首次 Ubuntu 打包测试错误依赖 Claude CLI，创建会话失败导致 SESSION_NOT_FOUND。发布在测试阶段停止。 | [首次运行](https://github.com/AwsomeName/agent/actions/runs/52132589891) |
| 2026-12-27 | AG-007 | 未通过 | 定向复测中，用量测试启动的运行时探测在 Jest 结束后超时，退出 1。 | [用量测试](test/usage-integration.test.js) |
| 2026-12-27 | AG-007 | 通过 | 用量测试隔离主机探测后，5 个套件、36 条复测通过，退出 0。 | [用量测试](test/usage-integration.test.js) |
| 2026-12-27 | AG-001 | 通过 | 5f81726 在 macOS arm64 上复跑全部 115 个套件、1,931 条用例，退出 0。 | [隔离脚本](scripts/test-isolated.js) |
| 2026-12-28 | AG-002 | 通过 | 干净安装直接验证独立 PTY，另测会话绑定。Ubuntu Node 16/20/22 安装、测试、打包通过。 | [标签 CI](https://github.com/AwsomeName/agent/actions/runs/52133790173) |
| 2026-12-28 | AG-021 | 通过 | Node 24 发布通过，已核对 npm 版本、包完整性和源码提交。用户设备实装待核实。 | [发布记录](https://github.com/AwsomeName/agent/actions/runs/52133790243) |
| 2026-12-28 | AG-010 | 通过 | Claude 流、诊断、进程与监控，文件发布、结果与见证共拆出七个模块，覆盖异常收尾。 | [文件变更](test/file-mutation-executor.test.js) |
| 2026-12-28 | AG-012 | 通过 | 长短路径恰好容纳与少一字节截断，入队和执行期限分离。 | [工作进程](test/utility-worker-supervisor.test.js) |
| 2026-12-28 | AG-014 | 通过 | 768 次修订，验证并发顺序、重连去重、隔离、空值和汇总不叠加。 | [负载用例](test/usage-store-performance.test.js) |
| 2026-12-28 | AG-015 | 通过 | CLI、IM、HTTP 权限、超时、脱敏和订阅与用量分离。 | [集成验证](test/usage-integration.test.js) |
| 2026-12-28 | AG-024 | 通过 | 两种通道的本地模拟测试通过，未提交真实任务。 | [Studio 控制](test/codexhost-studio.test.js) |
| 2026-12-28 | AG-024 | 未通过 | 286cdba 在 Ubuntu Node 16 有 6 条 CodexHost 用例超时，Jest 未退出，取消旧运行。 | [首次 CI](https://github.com/AwsomeName/agent/actions/runs/52176898458) |
| 2026-12-28 | AG-024 | 通过 | 显式关闭收到响应头后的连接，Node 16.20.2 定向复测 103 条通过。真实服务与客户端待验。 | [连接回收](test/codexhost-runtime.test.js) |
| 2026-12-28 | AG-001 | 通过 | f92fdf1 · macOS arm64 Node 20.20.2，npm run prepublishOnly 通过 121 个套件、2,009 条，退出 0。 | [隔离脚本](scripts/test-isolated.js) |
| 2026-12-28 | AG-002 | 通过 | 打包与架构检查 16 条通过。Ubuntu Node 16、20、22 的 [分支 CI](https://github.com/AwsomeName/agent/actions/runs/52178035299) 与标签 CI 均通过。 | [标签 CI](https://github.com/AwsomeName/agent/actions/runs/52178405631) |
| 2026-12-28 | AG-021 | 通过 | Node 24 发布通过。npm latest、gitHead 和 SHA-512 已核对，159 个文件的内容和权限与本地包一致。 | [发布记录](https://github.com/AwsomeName/agent/actions/runs/52178405713) |
| 2026-12-28 | AG-024 | 通过 | 顶层 Web 记录优先，缺失或无效时兼容旧路径。立即停止仅重试原轮次，完成、替换或换轮后停止重试。 | [发现](test/codexhost-runtime.test.js) · [停止](test/codexhost-bridge.test.js) |
| 2026-12-28 | AG-001 | 通过 | f1f3f6c · macOS arm64 Node 20.20.2，npm run prepublishOnly 通过 121 个套件、2,019 条，退出 0。 | [隔离脚本](scripts/test-isolated.js) |
| 2026-12-28 | AG-002 | 通过 | 打包与架构守卫 16 条通过。f1f3f6c 在 Ubuntu Node 16、20、22 的分支 CI 均通过。 | [分支 CI](https://github.com/AwsomeName/agent/actions/runs/52284043936) |
| 2026-12-28 | AG-002 | 未通过 | 同一提交的标签 CI 中 Node 16、20 通过，Node 22 测试步骤退出 1，未执行打包。失败原因待核实。 | [标签 CI](https://github.com/AwsomeName/agent/actions/runs/52284044043/job/161691022194) |
| 2026-12-28 | AG-002 | 通过 | macOS arm64 Node 22.22.2 本地隔离复测 121 个套件、2,019 条全部通过，退出 0。未复现标签 CI 失败。 | [隔离脚本](scripts/test-isolated.js) |
| 2026-12-28 | AG-021 | 通过 | Node 24 发布通过。已核对 npm latest、gitHead 和 SHA-512，159 个文件的内容和权限与本地包一致。 | [发布记录](https://github.com/AwsomeName/agent/actions/runs/52284043937) |

## 未来规划

### 待排期 · 回归与兼容性 · 当前

**验收** 在支持的主机上核对退出码、端到端交互与降级结果，保留平台及版本记录。

- **AG-011 · 历史退出异常**。[会话存储测试](test/session-store.test.js) 与[持久化测试](test/session-store-durability.test.js) 已在清理阶段收尾，保留生产写入重试。
- **AG-012 · 夹具和计时**。历史测试在长路径、探测及大目录分页场景出现波动。继续跟踪不同主机与临时目录下的回放和超时情况。
- **AG-013 · 兼容性**。CI 的 Node 16 主版本不能代替 16.0.0 实测。
- **AG-014 · 账本性能**。逐次追加保留 fsync。三组配对测试取中位数，单写 P95 从 50.192 降到 20.776 ms，并发 P95 从 89.240 降到 39.277 ms，冷重开首次同步从 96.527 降到 52.479 ms。独立复测分别为 22.692、41.048、32.209 ms。文件系统负载影响耗时，长历史内存和客户端实测待补。
- **AG-016、AG-017 · 环境依赖**。macOS 和 glibc ≥ 2.28 的 Linux 各带 x64、arm64 预编译文件。用 `CHATCC_DISABLE_BUNDLED_PTY=1 chatcc doctor pty` 验证独立安装。musl、旧 glibc 或定制系统可按[说明](README.md)自行编译外部模块。原生 Windows 按[有限模式](src/platform-profile.js)验收。

### 待排期 · 先优化整体框架

- AG-010 至 AG-013，补行为基线，拆分职责，监控回归，复核最低版本。

**验收** 两种环境退出 0，无结束后日志，默认环境跳过均有说明，兼容声明与实测一致。

### 待排期 · 计量和订阅

- AG-014、AG-015，比较实际用量与同步结果，按 Agent 核对订阅来源。

**验收** 重连不重复计数，汇总与明细不叠加，缺失值不记零，可查询与不可查询的订阅明确区分。

### 待排期 · Terminal 与升级

- AG-016、AG-017，完成能力探测、按需安装、诊断、启用和迁移验证。

**验收** 支持平台可交互并重连，缺 PTY 时安装、配对、聊天、会话、文件和升级均可用。

### 待排期 · 手机端体验

- AG-018 至 AG-020、AG-022，按 Android 与 iOS 分别验证真实设备。

**验收** 留存版本、设备、会话恢复、审批、长任务反馈、文件操作和解绑结果，明确尚不支持的功能。

### 待排期 · 协议开放与对照研究

- AG-023、AG-024，评估第三方接入与 CodexHost 可借鉴设计。

**验收** 有协议范围、最小互通验证、兼容性清单及有依据的取舍记录。

### 待排期 · 发行与部署核查

- AG-021，回查历史版本、各渠道记录及主机版本，更新安装和升级指引。

**验收** 每个渠道可追溯到版本与依据，真实安装、升级和验收结论分开记录。

## 知识与决策

### 决策

- **维护与汇报**。在本文件维护当前状态，按固定提交核对原文及相对路径。既有评估与测试记录作为历史证据保存。未核实的上线状态不得从工作项推断。
- **运行时边界**。Claude Code 优先使用 SDK。CLI 桥接使用双向 stream-json，经标准输入发送 user 事件，禁止打印模式。长任务持续监控并反馈状态，不加隐式强杀超时。
- **权限边界**。Agent 仅映射运行时支持的偏好与一次性选择，具体工具和沙箱由运行时裁决。Codex Direct 使用主机用户权限，仅适用于可信项目。ACP 只有握手支持时才恢复，不静默重放提示。
- **可选依赖**。随包 PTY 随 Agent 更新，只尝试修复自有 macOS 助手权限。用户或管理员独立管理外部 PTY，Agent 不改动外部副本或安装编译器。原生 Windows 仅支持基础聊天、Claude CLI、诊断、配对和文件浏览等有限功能。

### 项目约定

- **仓库范围**。代码、测试和公开文档保持一致。不在此仓库加入 Mac 客户端代码或 Mac Catalyst 规划。安全问题走私密渠道，记录中不保留凭证和原始会话。

### 常用资料

- [项目评估](PROJECT_ASSESSMENT.md)
- [回归历史与复现](P0_REGRESSION.md)
- [隔离脚本](scripts/test-isolated.js)
- [架构约束测试](test/agent-architecture-guard.test.js)

### 快捷入口

- [安装与排障](README.md)
- [仓库约定](AGENTS.md)
- [开发与隔离测试](CONTRIBUTING.md)
- [安全说明](SECURITY.md)
