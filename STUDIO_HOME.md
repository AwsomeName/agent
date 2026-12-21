# CCLink Agent

> 2026-12-21 · 本地资料已核对，待按 Studio v2 规范预检并核对 Hub 历史档案。根目录本文件是项目状态的唯一维护源。

## 项目概览

CCLink Agent 是 CCLink 的主机端程序。开发者在自己的电脑或服务器上运行 Agent，通过 CCLink App 或 Studio 远程访问项目、继续编程会话、处理工具审批、查看文件和使用终端。实际能力取决于主机平台、运行时预检、客户端和授权。

| 项目 | 当前结论 |
| --- | --- |
| 源码 | [AwsomeName/agent](https://github.com/AwsomeName/agent) · 本地 main · [f405e37](https://github.com/AwsomeName/agent/commit/f405e370883f73a46aa28ab3d5daab823dd8ba0d) · MIT |
| 开发版 | [chatcc-agent 0.8.51](package.json)，[版本读取](src/version.js)与[本地 CLI 记录](PROJECT_ASSESSMENT.md)一致 |
| 正式发布 | npm 最新版、发布日及对应提交待核实。当前回归进程退出异常，开发版尚未通过本轮验收 |
| 实际部署 | 用户自行安装。在线主机版本、手机与 Studio 联调版本、真人验收范围待核实 |
| 当前重点 | 下一轮先优化整体框架。质量方面优先消除会话存储测试遗留的异步写入，复核两种环境退出码 |

**精选待办**

- AG-010 · 先梳理运行时桥接、会话和文件变更的职责，再按已有行为测试逐步优化。
- AG-011、AG-012 · 修复测试清理、回放夹具及不稳定用例，保留失败证据。
- AG-014、AG-015 · 验证用量同步与性能，分别核实各 Agent 可查询的订阅信息。
- AG-016 · 补齐远程项目按需安装和启用 Terminal 的流程。

## 研发进度

编号长期保留。已验证仅指表内限定的工程检查，真人验收和发布另列。风险项仍需处理。当前编号供本项目使用，待与 Hub 已有编号对照。优先级为建议，下一轮产品工作顺序沿用原项目备忘。

| 编号 | 优先级 | 工作项 | 状态 | 下一步 | 依据 |
| --- | --- | --- | --- | --- | --- |
| AG-001 | P0 | 核对隔离回归覆盖范围 | 已验证 | 固定提交、文件名和用例名，后续复跑对比退出码 | [T01–T04](P0_REGRESSION.md) |
| AG-002 | P1 | 包版本、锁文件及打包内容预演 | 已验证 | 另验真实安装与升级，见 AG-017 | [T05](package.json) |
| AG-003 | P1 | 配对、设备同步及远程会话契约 | 已验证 | 按 AG-018 补真实设备流程 | [T04](test/remote-workspace-session.test.js) |
| AG-004 | P1 | 运行时预检、协议回放与权限映射 | 已验证 | 按 AG-019 验证真实登录、审批与恢复 | [T04、T06](test/runtime-registry-integration.test.js) |
| AG-005 | P1 | Studio 文件访问边界与 Markdown 冲突保护 | 已验证 | 按 AG-020 补多端文件操作 | [T04](test/cclink-studio-remote.test.js) |
| AG-006 | P1 | 可选 PTY 隔离、降级与交互用例 | 已验证 | 按 AG-016 补用户侧安装与迁移 | [T03、T04](test/external-node-pty-upgrade.test.js) |
| AG-007 | P1 | 用量采集、持久化与增量读取 | 已验证 | 按 AG-014 检查负载及客户端重连 | [T04、T07](test/usage-integration.test.js) |
| AG-008 | P2 | 命令行诊断、支持包与内置技能测试 | 已验证 | 升级时复核脱敏及技能覆盖保护 | [T04](test/support-bundle-cli.test.js) |
| AG-010 | P0 | 整体框架再迭代一轮 | 待办 | 梳理 Claude CLI 桥接、文件变更执行与状态存储，先补行为测试再拆分职责 | [维护成本评估](PROJECT_ASSESSMENT.md) |
| AG-011 | P0 | 消除测试结束后的写入重试 | 风险 | 清理定时器并等待写入收尾，保留生产重试行为。两种环境均须退出 0 | [T02、T04](src/session-store.js) |
| AG-012 | P0 | 消除回放路径依赖并核查时序波动 | 风险 | 重算夹具容量，分别复查运行时探测、SDK 提醒、停止信号和大目录分页 | [T02–T04](test/workspace-pty-manager.test.js) |
| AG-013 | P1 | 最低 Node.js 版本兼容 | 风险 | 在 16.0.0 和受维护的 LTS 复测，再决定兼容实现或提高门槛，同步元数据、锁文件、CI 和说明 | [T08](src/file-mutation-state-store.js) |
| AG-014 | P1 | 用量计量性能与 Studio 联调 | 待办 | 对比开关、并发与长历史，检查重连、去重、游标及缺失值 | [T07](src/usage-store.js) |
| AG-015 | P1 | 按 Agent 查询订阅 | 待办 | 核查各运行时支持的查询来源、授权和不可用提示，区分订阅与模型用量 | [原备忘、现有命令](src/usage-cli.js) |
| AG-016 | P1 | 远程项目按需安装和启用 Terminal | 待办 | 复现入口不可用，区分平台、依赖、权限与客户端问题，验证安装、诊断、重启及旧依赖迁移 | [原备忘、探测代码](src/terminal-capabilities.js) |
| AG-017 | P1 | 跨平台安装、诊断、配对与升级 | 待办 | 在 macOS、Linux、WSL 2 和原生 Windows 有限模式实测，覆盖无 PTY 和 Linux 编译 | [平台限制](README.md) |
| AG-018 | P1 | 移动端配对和会话验收 | 待办 | 记录客户端及运行时版本，实测新增设备、对话、长任务提醒与停止、重启恢复和解除配对 | [设备验收计划](PROJECT_ASSESSMENT.md) |
| AG-019 | P1 | 运行时与沙箱实机验收 | 待办 | 验证 SDK 缺失回退、Codex 失败提示与隔离边界、ACP 单次允许和拒绝及恢复失败 | [权限约定](src/runtime-permission-profile.js) |
| AG-020 | P1 | 文件浏览与变更联调 | 待办 | 验目录、读取、搜索、传输、冲突和越界拒绝，区分平台限制 | [文件路由](src/file-mutation-route.js) |
| AG-021 | P1 | 核对发布历史与实际部署 | 待办 | 对照 npm、版本提交、主机版本与 Hub 日报，补齐渠道、已知限制、安装和升级说明 | [版本说明](README.md) |
| AG-022 | P2 | Android 与 iOS 手机支持（期望） | 待办 | 按平台核对既有 App 能力和远程项目缺口，分别留存真机结果 | [原备忘、会话兼容](test/remote-workspace-session.test.js) |
| AG-023 | P2 | 开放第三方接入协议（期望） | 待办 | 评估协议范围、鉴权、能力发现、版本兼容与最小客户端示例 | [原备忘、协议实现](src/remote-protocol.js) |
| AG-024 | P2 | 对照研究 CodexHost | 待办 | 核对参考项目和版本，比较框架、用量、终端和多端接入，记录取舍 | 原项目备忘 |

## 功能清单

以下按开发版列出使用入口和验收方法。主机支持不代表指定客户端已有入口。

| 用户操作 | 可用范围与验收方法 | 关联工作 |
| --- | --- | --- |
| 安装、配对与设备管理 | 用 `chatcc pair` 配对后单独启动，检查 `status` 和 `ping`。增加第二台设备，在 App 解除其中一台后验证访问失效 | AG-003、AG-017、AG-018 |
| 远程对话与会话恢复 | 默认 Claude Code。创建远程项目会话，确认工作区一致、流式输出连续、显式停止生效、重启后可恢复。检查旧版移动端兼容 | AG-003、AG-004、AG-018、AG-022 |
| 选择运行时和审批 | 用 `chatcc runtimes` 检查预检，按会话选择可用的 Codex 或 ACP Beta。分别试单次放行、拒绝和不支持恢复的情况 | AG-004、AG-019 |
| 文件与 Markdown | 在授权目录浏览、搜索、读取和修改测试文件。外部编辑后保存应报告冲突，越界写入应失败。原生 Windows 仅验支持的浏览功能 | AG-005、AG-020 |
| 终端 | 分别验证单次命令与持久交互。独立安装 PTY 后用 `chatcc doctor pty` 诊断，重启后测试输入、调整大小、中断、重新连接和关闭。原生 Windows 不支持 | AG-006、AG-012、AG-016 |
| 查看模型用量 | 用 `chatcc usage health`、`chatcc usage sync --limit 20` 检查账本与分页。核对断线重拉不重复计数。缺失值保留为空，费用与订阅另行核实 | AG-007、AG-014、AG-015 |
| 运维与技能 | 用 `chatcc sessions`、`chatcc env`、`chatcc logs`、`chatcc support-bundle` 排查故障，分享前复查脱敏。用 `chatcc skill list` 和 `chatcc skill doctor grill-me` 核对技能 | AG-008、AG-017 |

## 研发动态

| 时间或版本 | 进展 | 渠道与证据 |
| --- | --- | --- |
| 2026-12-21 · 0.8.51 | 离线安装受阻后取得两轮完整回归，第二轮断言全过，进程退出仍失败。详见 T01–T04 | [本地回归记录](P0_REGRESSION.md)，没有据此判定上线 |
| 0.8.51 · 本地 main | 用量采集与同步、Studio 远程接口、独立终端模块探测已在源码中实现 | [开发版评估](PROJECT_ASSESSMENT.md)及下方模块。各功能首次发布版本待核实 |
| 0.8.33 · 日期待核实 | [README](README.md) 记载 ACP V1 Beta 目录和针对具体轮次的停止确认，Android 端到端验收单列 | 历史功能版本记录，npm 发布日期及客户端覆盖待核实 |

**渠道核对** · 本地 main 与本地缓存的 origin/main 均指向 f405e37。本地未见版本标签，尚未核对完整提交历史、远端最新分支和 Hub 日报。npm 为文档指定的分发渠道，不能用开发分支推断公开版本。部署版本须按实际主机记录，App 与 Studio 分开验收。跟踪项 AG-021。

## 技术架构

主机运行 Node.js 与 CommonJS。依赖和命令入口见 [package.json](package.json)，锁定版本见 [npm-shrinkwrap.json](npm-shrinkwrap.json)。[CI](.github/workflows/ci.yml) 在 Ubuntu 配置 Node.js 16、20、22，运行结果待核实。

| 边界 | 模块职责与接口 |
| --- | --- |
| 启动与接入 | [CLI](src/cli.js) 分发用量和[守护进程命令](src/daemon.js)。[主进程](src/index.js) 组合 IM、加密传输、运行时、文件和终端服务。[消息目录](src/agent-message-catalog.js) 与[路由](src/agent-message-router.js) 对接移动端 |
| Studio 远程项目 | [远程服务](src/cclink-studio-remote.js) 通过 `/cclink-studio/v1` 提供能力、协议检查、文件、终端命令、运行时会话和用量接口。HTTP 按权限及工作区根目录检查，运行时响应通过 SSE 输出。[测试](test/cclink-studio-remote.test.js) 覆盖越界、符号链接和敏感目录 |
| 运行时与会话 | [注册表](src/runtime-registry.js) 负责发现与预检，[桥接层](src/runtime-bridge.js) 按会话路由到 [Claude](src/runtimes/claude-code.js)、[Codex](src/codex-bridge.js) 或 [ACP](src/acp-bridge.js)。[会话存储](src/session-store.js) 负责写入和重试。ACP 需 Node.js 18 或更高版本，目录项需单独安装、登录与预检 |
| 文件访问 | [文件服务](src/file-service.js) 负责目录和检索，[Markdown 服务](src/markdown-file-service.js) 处理保存冲突。[执行器](src/file-mutation-executor.js) 和[状态存储](src/file-mutation-state-store.js) 分离变更执行与恢复 |
| Terminal | [命令桥接](src/terminal-bridge.js) 与[工作区 PTY](src/workspace-pty-manager.js) 分开。后者维护连接及回放，通过[外部模块探测](src/external-node-pty.js) 查找同一 npm 前缀下独立安装的 node-pty 1.1.0 |
| 用量 | [采集器](src/usage-collector.js) 接收 Claude CLI、SDK 及 Codex 可观测用量，[账本](src/usage-store.js) 以 JSONL 追加修订，按所有者和游标同步。IM 走 `usage_sync_request` 与 `usage_health_request`，HTTP 的 `/usage/sync` 和 `/usage/health` 需 `usage:read` |

## 质量与风险

### 验证记录

下列记录来自 [P0 回归](P0_REGRESSION.md) 和 [项目评估](PROJECT_ASSESSMENT.md)，基线为 2026-12-21、f405e37、macOS arm64、Node.js 20.20.2、npm 10.8.2。这里复核既有结果，没有重新执行测试或打包。

| 记录 | 工作项 | 场景 | 实际结果 |
| --- | --- | --- | --- |
| T01 | AG-001 | 首次离线 | 缺 zod 4.4.3 缓存，Jest 未启动。补充检查 61 个文件 693 条通过，2 个文件缺 ws，49 个未跑。后续安装成功，见 T02 |
| T02 | AG-001、AG-011、AG-012 | 默认依赖，长临时路径 | 套件 106 过、5 败、1 跳过。用例 1,874 过、5 败、3 跳过。耗时 293.611 秒，退出 1 |
| T03 | AG-006、AG-012 | 定向复测 | 原条件复跑 5 个文件，224 过、2 败。改短路径后回放通过，探测仍超时。单独放宽探测测试时限后通过。另装可选模块，3 条终端用例通过 |
| T04 | AG-001、AG-003、AG-004、AG-005、AG-006、AG-007、AG-008、AG-011、AG-012 | 短路径，独立 node-pty 1.1.0 | 112 个套件、1,882 条用例全过，无跳过。耗时 230.767 秒，报告 success 为真，进程退出 1。与 T02 用例清单相同，路径和依赖同时变化，不能归因于单一因素 |
| T05 | AG-002 | 版本及包内容预演 | CLI 与包版本一致，两份锁文件相同。预演 122 个文件、压缩 408,642 字节，含锁文件和原生辅助程序源码。真实升级待验 |
| T06 | AG-004、AG-019 | Claude 协议与长任务 | 两份 2.1.190 样本回放通过，SDK 缺失时选用 CLI，模拟首条输出等待、静默和工具等待均有提醒。实际通知送达待验 |
| T07 | AG-007、AG-014 | 用量模拟 | 30 轮合成事件生成 90 条记录，累计约 1,627 毫秒，重开首次同步约 19 毫秒。未调用模型，不能推算线上消息延迟 |
| T08 | AG-013 | 最低版本兼容模拟 | 包声明 Node.js ≥16.0.0。Node.js 20 模拟数组缺少 .at() 后写入返回 USAGE_WRITE_FAILED，真实早期 16 环境待复测 |

### 阻塞、复测和技术债

- **AG-011 · 回归未通过**。[会话存储测试](test/session-store.test.js) 与[持久化测试](test/session-store-durability.test.js) 注入写入失败后，延迟重试可能在测试结束后输出日志。两轮均出现此现象。评估用 `flushForShutdown` 收尾，保留故障注入。现有日志不能证明用户数据写入失败。
- **AG-012 · 夹具和计时**。[回放队列](src/workspace-pty-manager.js) 按完整消息字节淘汰，测试上限 320 字节，长路径 322、短路径 292。应同时保留截断和重放断言。[运行时探测](test/utility-worker-supervisor.test.js) 的任务时限为 15 秒，Jest 默认 5 秒，第二轮耗时 4,591 毫秒。SDK 等待、CLI 停止信号及十万条目录分页在原条件复跑通过，波动原因待查。
- **AG-013 · 兼容性**。用量与文件状态存储使用 Node.js 16.6.0 引入的数组方法。CI 的 16 主版本不能代替 16.0.0 实测。
- **AG-014 · 性能待测**。同步加锁、落盘、首次历史回放和常驻修订可能影响响应，目前无自动清理。对照测试记录事件循环延迟、消息耗时中位数及 P95、内存和首次同步耗时。确认影响后再比较 Worker 与异步单写队列，复核顺序、崩溃恢复、去重和隔离。
- **AG-016、AG-017 · 环境依赖**。原备忘报告远程项目无法使用 Terminal。Agent 已有[手动安装说明](README.md)和探测逻辑，具体故障层待定位。旧版内嵌副本不再识别。Linux 无预编译包时需核对 Python、编译工具和 node-gyp 版本，原生 Windows 按[有限模式](src/platform-profile.js)验收。

## 未来规划

以下为建议排期，顺序沿用项目备忘。完成日期均未确认，阶段验收以可复核记录为准。

| 阶段 | 预计完成日期 | 具体工作 | 验收标准 |
| --- | --- | --- | --- |
| 先优化整体框架 | 待确认 | AG-010 至 AG-013，补行为基线，拆分职责，清理测试，复核最低版本 | 两种环境退出 0，无结束后日志，默认环境跳过均有说明，兼容声明与实测一致 |
| 计量和订阅 | 待确认 | AG-014、AG-015，比较实际用量与同步结果，按 Agent 核对订阅来源 | 重连不重复计数，汇总与明细不叠加，缺失值不记零，可查询与不可查询的订阅明确区分 |
| Terminal 与升级 | 待确认 | AG-016、AG-017，完成能力探测、按需安装、诊断、启用和迁移验证 | 支持平台可交互并重连，缺 PTY 时安装、配对、聊天、会话、文件和升级均可用 |
| 手机端体验 | 待确认 | AG-018 至 AG-020、AG-022，按 Android 与 iOS 分别验证真实设备 | 留存版本、设备、会话恢复、审批、长任务反馈、文件操作和解绑结果，明确尚不支持的功能 |
| 协议开放与对照研究 | 待确认 | AG-023、AG-024，评估第三方接入与 CodexHost 可借鉴设计 | 有协议范围、最小互通验证、兼容性清单及有依据的取舍记录 |
| 发布前核查 | 待确认 | AG-021，回查历史版本、各渠道记录及主机版本，更新安装和升级指引 | 每个渠道可追溯到版本与依据，真实安装、升级和验收结论分开记录 |

## 知识与决策

- **维护与汇报**。在本文件维护当前状态，Hub 接收原文副本和脚本生成的回执。既有评估与测试记录作为历史证据保存。未核实的上线状态不得从工作项推断。
- **运行时边界**。Claude Code 优先使用 SDK。CLI 桥接使用双向 stream-json，经标准输入发送 user 事件，禁止打印模式。长任务持续监控并反馈状态，不加隐式强杀超时。
- **权限边界**。Agent 仅映射运行时支持的偏好与一次性选择，具体工具和沙箱由运行时裁决。Codex Direct 使用主机用户权限，仅适用于可信项目。ACP 只有握手支持时才恢复，不静默重放提示。
- **可选依赖**。终端依赖由用户或管理员独立管理。Agent 安装或升级不应改动外部 PTY，不自动安装编译器。原生 Windows 仅支持基础聊天、Claude CLI、诊断、配对和文件浏览等有限功能。
- **仓库范围**。代码、测试和公开文档保持一致。不在此仓库加入 Mac 客户端代码或 Mac Catalyst 规划。安全问题走私密渠道，记录中不保留凭证和原始会话。
- **快捷入口** · [安装与排障](README.md) · [仓库约定](AGENTS.md) · [开发与隔离测试](CONTRIBUTING.md) · [安全说明](SECURITY.md) · [项目评估](PROJECT_ASSESSMENT.md) · [回归历史与复现](P0_REGRESSION.md) · [隔离脚本](scripts/test-isolated.js) · [架构约束测试](test/agent-architecture-guard.test.js)
