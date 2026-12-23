# 远程终端（PTY）产品方案

对应 STUDIO_HOME.md 的 AG-016。方案经 Claude 与 agy 独立评估，结论一致。

## 问题

用户能打开远程项目，但很多远程机器上持久终端不可用。

根因是一个分发策略加四处断档：

- **分发**：`node-pty` 不随 Agent 安装，每台新机器默认不可用，必须手动装 `node-pty@1.1.0`，装完还要重启。
- **探测**：Studio 远程路径（`src/cclink-studio-remote.js`）调用了不存在的 `terminalCapabilities()`，并硬编码 `TERMINAL_COMMAND: true`，与 IM 路径的能力判断不一致。
- **诊断**：`chatcc doctor` 不检查 PTY，`doctor pty` 对所有失败原因只给同一条安装命令。
- **客户端**：IM 路径已上报 PTY 状态和原因，但没有修复指引，用户点了才发现失败。

## 约束

- Agent 安装或升级不得改动外部 PTY。
- 不自动安装编译器或系统包。
- 原生 Windows 不支持持久终端，缺 PTY 不影响核心能力。

## 方案取舍

| 方案 | 结论 |
|---|---|
| E 能力协商（`pty` / `command_only` / `none` + 原因） | 采用，阶段 1 |
| A 按原因分流的诊断与引导 | 采用，阶段 1 |
| D2 无 PTY 时明确降级为单次命令 | 采用，阶段 1 |
| B 用户显式授权安装（`chatcc pty install` + 客户端按钮 + 热重探） | 采用，阶段 2、3 |
| D1 python3 PTY 后端 | 远期备选，视 B 上线后的失败统计再定 |
| C 随包或多平台预编译包 | 不做。Node ABI × OS × 架构 × libc 矩阵维护成本过高，C1 还违反所有权约束 |

B 必须守住的边界：

- 只由用户显式运行 CLI 或在客户端确认后触发。
- 绝不挂进 `install` / `postinstall` / `npm_upgrade`。
- 只操作外部同级前缀的 `node-pty@1.1.0`。
- 不装编译器，缺环境直接返回原因和手动指引。
- 原生 Windows 直接拒绝，返回 `platform_unsupported`。

## 阶段 1：能力协商、探测修复、诊断分流（E + A + D2）

目标：消除"点了才失败"，统一 IM 与 Studio 的能力视图。

主要改动：

- `src/cclink-studio-remote.js`：修复 `terminalPtyAvailable()`，`TERMINAL_COMMAND` 按平台策略上报，`serverMeta()` 和 `capabilityProbe()` 透出一致的终端能力。
- `src/server-info.js`：新增统一 `terminal_capability`：`{ level, pty_status, pty_reason, remediation_kind, remediation_command, can_remote_install }`，保留旧字段兼容。
- `src/pty-doctor.js`：按 reason 分流修复建议，检测旧内嵌副本，原生 Windows 不给安装命令。
- `src/external-node-pty.js`：只读标记旧内嵌副本，不加载。
- `src/doctor.js`、`src/daemon.js`：`chatcc doctor` 加非阻塞的 PTY 摘要，补全 `doctor pty` 帮助。
- `README.md`：同步说明。

验收：

1. 无 `node-pty` 时，IM 与 Studio 两条路径都上报 `level: command_only`、`node_pty_external_not_installed` 和带正确 `--prefix` 的命令。
2. 原生 Windows 上报 `level: none`、`platform_unsupported`、`can_remote_install: false`。
3. `spawn_helper_not_executable`、`abi_mismatch`、`version_unsupported`、旧内嵌副本，各自输出对应的原因与修复命令。
4. `chatcc doctor` 展示 PTY 状态，缺 PTY 时核心检查仍为通过。

## 阶段 2：显式授权安装与热重探（B，本地）

目标：一条命令完成安装、自检，运行中的 Agent 免重启识别。

主要改动：

- 新增 `src/pty-installer.js`：校验平台、锁定与 Agent 一致的 npm 前缀、复用镜像回退、必要时修 macOS `spawn-helper` 权限、安装后做真实 spawn 自检。
- `src/daemon.js`：新增 `chatcc pty status|install`，支持 `--yes`、`--dry-run`。
- `src/workspace-pty-manager.js`、`src/index.js`：新增 `refreshPtySupport()`，清除失败缓存并重探，广播新的 `server_meta`，已加载过旧版或 ABI 变化时返回 `restart_required`。
- `README.md`：主安装指引改为 `chatcc pty install`。

验收：

1. 干净机器上安装后，只存在外部前缀的 `node-pty`，Agent 内嵌目录无副本，自检通过。
2. 运行中的 Agent 安装后从 `command_only` 切到 `pty`，不中断会话。
3. Agent 升级后外部 `node-pty` 未被触碰。
4. 原生 Windows、无编译器 Linux：明确失败并给出手动指引，不影响 Agent 运行。

## 阶段 3：客户端远程授权触发（B，端到端）

目标：Studio 里"安装持久终端"→ 二次确认 → 后台执行 → 入口自动可用；失败回落到阶段 1 的分流指引。

主要改动：

- `src/agent-maintenance-service.js`、`src/utility-worker.js`、`src/agent-message-router.js`：新增 `pty_install_request` / `pty_install_response`，复用 `upgrade_agent` 的单飞锁、超时和 Worker 隔离。
- `src/cclink-studio-remote.js`、`src/remote-protocol.js`：新增能力位和受 scope 保护的安装接口。
- Studio 客户端：按 `terminal_capability.level` 渲染入口、引导卡片、授权弹窗和进度。

验收：

1. 端到端：缺 PTY 的远程机显示引导而非静默失败，确认安装后可直接打开终端，输入、调整大小、重连均正常。
2. 重复点击返回 `PTY_INSTALL_IN_PROGRESS`，失败返回结构化原因，安装期间事件循环无卡顿。
3. 统计失败原因，若无编译器 Linux 占比显著，再评估 D1。

## 状态

| 阶段 | 状态 |
|---|---|
| 阶段 1 | 代码完成，相关测试通过（52/52）；完整套件 1894 通过，1 个 file-mutation-state-store 用例并行时超时，单跑 34/34 通过 |
| 阶段 2 | 待办 |
| 阶段 3 | 待办，含 Studio 客户端仓库改动 |

## 前置项（阶段 3 之前）

`src/cclink-studio-remote.js` 目前只有单次命令（`terminal.command`），未接入 `WorkspacePtyManager`。阶段 1 只修复了能力的如实上报；要让 Studio 远程连接使用持久终端，需先单独完成该接入，再做阶段 3 的安装按钮。
