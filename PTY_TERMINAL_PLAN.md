# 远程终端（PTY）产品方案

对应 STUDIO_HOME.md 的 AG-016。2026-12 依据 CodexHost 对照研究重新设计：随包带上游预编译文件，开箱即用。

## 当前状态

原方案要求每台机器手动安装外部模块。现在 Agent 随包提供四种 Unix 预编译文件，工作区持久终端通过真实启动探测后才声明可用。Studio 远程服务已接入持久终端，支持能力查询、故障诊断和断线重连。客户端修复指引仍待联调。

## CodexHost 对照结论

- CodexHost 用 `node-pty@1.2.0-beta.15`，直接复制上游预编译的 `pty.node`，按系统和 CPU 架构分发，并修复 macOS `spawn-helper` 的执行权限。
- 它的 npm 版本使用用户本机 Node，独立发行版才打包 Node。平台包 43.5 MB（darwin-arm64）、36.1 MB（linux-x64）大，是因为带了 Node 运行时，不是因为 PTY。
- 1.2 版的 `pty.node` 基于 N-API（`node-addon-api`），可在兼容的 Node 版本间复用。同一份文件已在 Node 20 和 22 上通过真实 PTY 测试（macOS arm64）。

原来否决「随包预编译」，是担心 Node ABI × 系统 × 架构 × libc 矩阵。上游负责预编译，使用 N-API 减少了按 Node 版本分别打包的需求，运行兼容性仍需实测。

## 新方案：随包副本 + 外部兜底

**加载顺序**：随包副本（`src/vendor/node-pty`）→ 用户外部安装的 `node-pty@1.1.0` → 降级为单次命令（`command_only`）。

- 随包文件由 Agent 管理，升级时整体替换。外部副本仅供检查和加载，Agent 不更改其文件或权限。
- 只带 4 个 Unix 平台：darwin-arm64、darwin-x64、linux-arm64、linux-x64。不带 Windows（原生 Windows 不支持持久终端，且文件 11–30 MB）。
- 用 `scripts/vendor-node-pty.js` 从固定版本 tarball 生成，校验 sha512 integrity，只保留 `lib/*.js`、`package.json`、LICENSE 和各平台 `pty.node` / `spawn-helper`。
- macOS `spawn-helper` 打包时设 0755，加载前检查，缺权限则尝试修复。
- 同步检查覆盖加载与助手权限。异步能力探测用异步文件接口检查随包预编译文件和修复助手权限，并要求真实 shell 输出标记并正常退出。随包副本在任一步失败时，外部副本从加载开始重新检查。
- `CHATCC_DISABLE_BUNDLED_PTY=1` 只检查外部副本，`CHATCC_FORCE_TERMINAL_PTY=0` 禁用二者。
- `chatcc doctor pty` 报告实际来源、活动版本、随包路径和失败原因，保留外部版本与预期路径。随包助手修复失败且外部缺失时，诊断与 Studio 均指向该助手的实际路径。

### 初次打包对比（P1 加固前的 `npm pack` 快照）

| | 压缩包 | 解压后 | 文件数 |
|---|---|---|---|
| 0.8.60 基线 | 411,523 B | 1,826,982 B | 123 |
| 加 4 个 Unix 平台 | 522,699 B | 2,235,681 B | 141 |
| 增量 | +111,176 B（约 +27%） | +408,699 B（约 +22%） | +18 |

P1 加固后，`npm pack --dry-run --json` 报告压缩包 525,039 B，解压后 2,246,159 B，共 145 个文件。打包测试逐项检查四个 `pty.node` 和两个 macOS 助手，并要求压缩包小于 700 KiB 且不含 Windows 原生二进制文件。

### P1 验证记录

- macOS arm64、Node 20.20.2 上，干净前缀只安装 Agent 打包产物，`test-transport` 宣告持久终端可用，打开真实 PTY 并收到关闭和退出事件。禁用随包副本且外部缺失时，升级保留状态，只有 PTY 降级。
- 在另一临时前缀安装真实的外部 `node-pty@1.1.0`，跳过安装脚本后，诊断准确指出缺少执行权限的外部助手。手动恢复该助手的执行权限后，随包副本缺失、模拟启动失败和仅外部模式均通过外部真实启动探测。

## 风险与待验证

- **Linux x64 已实测**。在主机（Ubuntu 22.04.5 LTS，x86_64，glibc 2.35）上，使用经官方 SHA-256 校验的临时 Node 16.20.2、18.20.8、20.20.2，`probeNodePtySupport()` 均返回 `available: true, bundled: true`。另起交互式 `/bin/sh`，确认输入输出均为 TTY，输入回显与 `read` 后的格式化输出均匹配。`resize(117, 39)` 后，`stty size` 从 `24 80` 变为 `39 117`（行、列），三次退出码和信号均为 0。
- **Linux arm64 待实测**。仅完成二进制检查，待补同样的真实 PTY 测试。
- **Linux 动态库要求**。`readelf` 显示两份 Linux `pty.node` 均导入 `fcntl64@GLIBC_2.28`，最高版本要求为 `GLIBC_2.28`、`GLIBCXX_3.4.22` 和 `CXXABI_1.3.9`。glibc 2.28 是符号下限，尚未在该版本上运行。
- **musl / 旧 glibc**（Alpine、CentOS 7）不覆盖，走外部安装或降级。
- **beta 版本**：当前固定使用带 Linux 预编译文件的 `1.2.0-beta.15`，需跟进上游稳定版。
- **Node-API 要求**。`nm -u` 与头文件比对显示，四份 `node-pty@1.2.0-beta.15` 的导入函数最高需要 N-API 5（`napi_add_finalizer`）。`objdump -d` 确认四份 `node_api_module_get_api_version_v1()` 均返回 **8**，按模块声明要求 N-API 8。[Node.js 版本矩阵](https://nodejs.org/api/n-api.html#node-api-version-matrix)列明 Node 16.0.0 起支持版本 8，与 Agent 的 `engines >=16.0.0` 一致。Linux x64 已用 Node 16.20.2（N-API 8）验证，16.0.0 下载超时，未实跑。
- **macOS arm64 回归**。本机 Node 18.20.8、20.20.2、22.22.2、24.24.0 均通过 `test/bundled-node-pty.test.js` 全部 14 项，含随包真实启动探测。本机未找到 Node 16。

## Studio 远程持久终端 API

`/cclink-studio/v1/terminal/pty` 下的操作均要求 `terminal:pty` 和令牌中的客户端身份。通过 `GET /cclink-studio/v1/capabilities` 的 `capabilities.terminal_pty` 判断可用性，`terminal_capability` 提供等级和修复建议，`pty_api`（兼容名 `terminal_pty_api`）列出端点和协议版本。上述两项也在 `GET /cclink-studio/v1/server_meta` 的 `server_meta.cclink_studio_remote` 内。发现需要 `server:meta`，不授予终端操作权限。`POST /cclink-studio/v1/terminal/command` 保持原行为。

| 方法与相对路径 | 请求与返回 |
|---|---|
| POST `open` | JSON 可传 `cwd` 或 `path`，默认工作区根目录。相对路径从该根目录解析，真实目录须同时位于服务根目录与令牌授权范围内。可指定 `terminal_id` 和 `cols`、`rows`（默认 80×24）。返回终端 ID、尺寸、`pty_protocol_version`、`terminal_seq` 和租约。独立终端的 `session_id` 等于 `terminal_id`，不绑定聊天会话。 |
| POST `attach` | 传 `terminal_id` 和已收到的 `after_seq`（别名 `last_seq`，默认 0）。返回此序号之后的 `events`、`terminal_seq` 和 `replay_truncated`。缓冲区默认 256 KiB，截断时返回 `first_available_seq`。 |
| POST `input`、`resize`、`signal` | 均传 `terminal_id`。输入用 `data` 发送原始字符串，可传递增的 `input_seq` 去重。调整尺寸传 `cols` 和 `rows`。信号传 `signal`，`SIGINT` 写入 Ctrl-C，`SIGTERM` 启动管理器的关闭流程。 |
| POST `keepalive`、`close` | 均传 `terminal_id`。默认每 30 秒续租一次，租约 90 秒。关闭请求确认后，通过退出事件确认进程结束。 |
| GET `events` | 要求 `Accept: text/event-stream`，其他格式返回 JSON 406。默认只推送当前客户端的实时事件。指定 `terminal_id` 可订阅单个终端，再加 `after_seq` 可从该游标重放。单独传游标返回 400。 |

SSE 首帧为 `ready`，单终端订阅包含重放范围。后续事件为 `terminal_pty_state`、`terminal_pty_output`（`data` 为原始输出）、`terminal_pty_error` 和 `terminal_pty_exit`。按终端记录已处理的 `terminal_seq`，重放帧带 `replay: true`。断流只取消订阅，重连可直接用带游标的 GET。单终端流在退出后结束。服务关闭时结束全部订阅并回收终端。

参数错误返回 400，权限或归属错误返回 403，终端不存在返回 404。PTY 不可用返回 503 和 `REMOTE_TERMINAL_PTY_UNAVAILABLE`。管理器错误码见 `error.details.pty_code`。工作目录检查限定启动目录，交互式 shell 仍具有宿主进程的权限。

## 阶段与状态

| 阶段 | 内容 | 状态 |
|---|---|---|
| 1 | 能力协商、探测修复、诊断分流（E + A + D2） | 完成，测试通过 |
| 2 | 随包副本、全程回退、诊断与打包测试 | macOS arm64（Node 18/20/22/24）回归通过，Linux x64（Node 16/18/20）真实交互、调整尺寸及退出通过。Linux arm64 仅完成符号检查，待实测 |
| 3 | `chatcc pty install` 作为不支持平台的兜底 | 降级，按需再做 |
| 4 | 远程授权安装按钮（Studio 客户端） | 大概率不需要，随包后视失败统计再定 |
| 5 | Studio 远程接入持久终端（`WorkspacePtyManager`） | 服务端完成，[HTTP 与 SSE 测试](test/cclink-studio-remote-pty.test.js) 已验证真实交互、重放、权限隔离和关闭回收 |

## 验收

1. 在支持的 Unix 主机上安装干净的 npm 包，无外部模块时 `terminal_workspace_pty` 为真，能通过 `test-transport` 打开和关闭真实 PTY。
2. 外部 `node-pty` 存在与否不影响随包副本；Agent 升级不触碰外部前缀。
3. macOS `spawn-helper` 无执行权限时自动修复，失败时上报明确原因。
4. musl 和旧 glibc 可用独立安装兜底。Unix 两种来源都不可用时保留 `command_only`，原生 Windows 为 `none`，核心能力不受影响。
5. 打包体积不超过预算。
