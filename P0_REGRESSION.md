# P0 回归记录 · 0.8.51

2026-12-21 · `main` · `f405e370883f73a46aa28ab3d5daab823dd8ba0d` · macOS arm64 · Node.js 20.20.2 · npm 10.8.2

**P0 已取得完整回归基线，验收仍未通过。** 两轮均覆盖提交中的全部 112 个文件，逐项核对文件名、用例全名和重名次数，1,882 条用例一致。第二轮没有断言失败或跳过，但 Jest 在测试结束后检测到异步日志，进程以 1 退出。

## 两次正式全量运行

2026-12-21 在工作区内导出同一提交，隔离 HOME、临时目录及 npm 缓存。网络可用后，`npm ci --ignore-scripts --no-audit --no-fund` 成功安装 359 个包，含 Jest 29.7.0、ws 8.21.0 和 zod 4.4.3。两次全量均使用仓库的 [隔离脚本](scripts/test-isolated.js) 和默认 Jest 超时。未修改源码、测试、锁文件或全局依赖。

| 条件 | 套件通过 / 失败 / 跳过 | 用例通过 / 失败 / 跳过 | 待办 | 耗时 | 退出码 |
| --- | --- | --- | ---: | ---: | ---: |
| [首轮 JSON](coverage/p0-retry-f405e37/p0-f405e37.json) · 默认依赖，较长临时路径 | 106 / 5 / 1 | 1,874 / 5 / 3 | 0 | 293.611 秒 | 1 |
| [第二轮 JSON](coverage/p0-retry-f405e37/p0-pty.json) · 短临时路径，另载入可选 node-pty 1.1.0 | 112 / 0 / 0 | 1,882 / 0 / 0 | 0 | 230.767 秒 | 1 |

两轮均无缺失、重复或多余测试路径。第二轮同时改变了临时路径和可选依赖，性能波动也可能影响结果。不能把差异全部归因于其中一项。默认安装的终端降级和模拟旧版包替换测试已通过。真实用户升级和跨设备联调仍待验证。

### 为何第二轮的 JSON 标记成功，进程却失败

第二轮报告显示 `success: true`、`wasInterrupted: false`。同时，标准错误中出现 `Cannot log after tests are done`，堆栈指向以下四处故障注入。Jest 29.7.0 的 `jest-runner/build/runTest.js` 在 `freezeConsole` 中遇到测试结束后的输出会设置 `process.exitCode = 1`。两轮都出现会话存储的延迟日志。

- [session-store.test.js](test/session-store.test.js#L22) 在清理时又调用普通 `flush()`。删除写入失败和目录同步失败的注入仍然有效，见 [382 行](test/session-store.test.js#L382) 和 [415 行](test/session-store.test.js#L415)。
- [session-store-durability.test.js](test/session-store-durability.test.js#L199) 模拟持续写入失败及 [目录关闭失败](test/session-store-durability.test.js#L240)。清理只恢复日志函数并移除临时目录。
- [SessionStore.flush](src/session-store.js#L195) 写入失败后默认再次调度。上述测试使用 60 秒延迟，[定时器](src/session-store.js#L237) 即使调用了 `unref()`，在其他测试仍运行时也能触发。短时间单跑可能看不到此问题。这些错误来自测试注入，没有证据显示用户数据写入失败。

**下一步优先修复测试清理。** 建议在上述测试退出前清理所有实例的待写定时器并等待写入收尾，可评估 [flushForShutdown](src/session-store.js#L203)。保留故障注入和生产重试行为。之后按两种环境复跑，要求无测试结束后日志且退出码为 0，同时解释默认环境的可选跳过。另需消除回放夹具的路径长度依赖并追踪计时波动。

## 首轮失败与定向复测

第一轮保留标准依赖和默认超时。随后在相同条件下复跑 5 个失败文件，226 条用例中 224 条通过、2 条失败。此轮结束时 Jest 提示一秒内未退出，进程随后自行退出，未强制终止。以下复测均单独计数。

| 文件 | 首轮错误 | 复测与判断 |
| --- | --- | --- |
| [Claude SDK](test/claude-sdk-bridge.test.js#L1364) | 首条输出等待提醒超过 Jest 的 5 秒时限 | 原条件复跑通过，耗时 235 毫秒。测试使用模拟时钟和模拟流，不能据此判断线上模型响应时间 |
| [Claude CLI](test/claude-timeout.test.js#L775) | 配置总超时后，模拟进程收到 SIGTERM，断言期待 SIGKILL | 原条件复跑通过。尚未定位信号次序变化原因，保留为时序风险 |
| [目录分页](test/file-service.test.js#L254) | 模拟 10 万条目录项，最大事件循环间隔 632 毫秒，要求低于 500 毫秒 | 原条件复跑通过。该指标是事件循环间隔，不能用整条用例的总耗时替代 |
| [终端回放](test/workspace-pty-manager.test.js#L464) | attach 后没有带 replay 标志的输出 | 原路径复跑再现。仅缩短临时根路径后通过。[回放队列](src/workspace-pty-manager.js#L462) 按完整 JSON 字节数淘汰消息。按夹具重建末条消息，长路径下为 322 字节，短路径下为 292 字节，测试上限为 320 字节。建议按夹具实际长度设置容量，保持截断和重放两个断言 |
| [运行时探测](test/utility-worker-supervisor.test.js#L404) | Worker 探测超出 Jest 默认 5 秒 | 原路径和短路径下的两次定向复跑都超时。仅将该项 Jest 时限调为 20 秒后，实测 4,836 毫秒通过。任务本身的时限为 15 秒。建议分开验证真实运行时发现和固定时限，调查耗时波动 |

首轮另有 3 条真实终端用例因副本未装可选模块而跳过。[工作区终端](test/workspace-pty-integration.test.js#L12) 的两条覆盖输入、调整尺寸、中断、关闭及 Agent 异常退出后的清理，[传输链路](test/test-transport-blackbox.test.js#L9) 的一条覆盖终端持久化。准备独立测试模块后，按标题筛选这 3 条均通过，未计入首轮通过数。

定向证据保存在同一目录，分别为 `recheck.json`、`short-path.json`、`worker.json` 和 `pty-check.json`。第二轮全量中 5 个首轮失败项均在默认超时下通过，运行时探测耗时 4,591 毫秒。两轮 JSON 的 SHA-256 分别为 `15343cc692f11324f392d03d5dddf814c8d275178601e2b34d00ce0f5b83f805` 和 `5f4ce9fbde76aa3d78a010b72bb18b9a9418b6b13c8563a9bbe25c2dbfcd657d`。

## 构建与打包

两份锁文件逐字节相同。本地 CLI 和包版本均为 0.8.51，原生辅助程序可执行。再次预演打包，122 个文件、压缩 408,642 字节、解包 1,817,857 字节，npm shasum 为 `580ada8399495a256cd816f5aceb34cc576315db`。包内包含 shrinkwrap 和原生辅助程序源码，未混入本地状态或编译产物。

## 复现与证据

在独立的临时 shell 中，从仓库根目录选择尚不存在的目录作为 `P0`，以下示例适用于本次 macOS arm64 环境。已有结果目录时先给 P0 选择一个新名字，避免覆盖证据。首轮与第二轮分别使用较长和较短临时路径。隔离脚本会在临时路径下创建并清理独立用户目录。

```sh
export ROOT="$PWD"
export P0="$ROOT/coverage/p0-rerun-f405e37"
test ! -e "$P0" || exit 1
mkdir -p "$P0/checkout" "$P0/tmp" "$P0/home" "$P0/npm"
git archive f405e370883f73a46aa28ab3d5daab823dd8ba0d | tar -xf - -C "$P0/checkout"
cd "$P0/checkout"
export HOME="$P0/home" TMPDIR="$P0/tmp" TEMP="$P0/tmp" TMP="$P0/tmp"
export npm_config_cache="$P0/npm" CHATCC_LOAD_HOST_ENV=0
npm ci --ignore-scripts --no-audit --no-fund
node src/cli.js --version
node scripts/test-isolated.js --json --outputFile="$P0/p0-f405e37.json"
BASE_EXIT=$?
echo "Jest exit $BASE_EXIT"
npm pack --dry-run --offline --json
```

第二轮仅将可选终端模块安装到临时前缀。此次预编译的 spawn-helper 缺少执行位，仅调整临时副本中的文件。测试通过副本内的符号链接加载该模块。此设置只用于测试，不会在项目或全局启用终端。

```sh
mkdir -p "$P0/pty"
npm install --prefix "$P0/pty" --no-audit --no-fund --no-save --ignore-scripts --package-lock=false node-pty@1.1.0
chmod 755 "$P0/pty/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper"
ln -s "$P0/pty/node_modules/node-pty" "$P0/checkout/node_modules/node-pty"
export TMPDIR="$ROOT" TMP="$ROOT" TEMP="$ROOT"
node scripts/test-isolated.js --json --outputFile="$P0/p0-pty.json"
PTY_EXIT=$?
echo "Jest exit $PTY_EXIT"
cd "$ROOT"
```

### 核对报告

在原仓库根目录运行，传入对应 JSON 和运行时记录的退出码。复核第二轮时替换为 `p0-pty.json` 和 `"$PTY_EXIT"`。脚本按固定提交核对测试路径。存在失败项时，即使路径完全一致也会返回非零。本次 6 份原始 JSON 包含本地路径与诊断信息，存放在 Git 忽略的 `coverage/p0-retry-f405e37/` 下，仅供本地核对。清理 coverage 目录会移除这些报告。

```sh
node - "$P0/p0-f405e37.json" "$BASE_EXIT" <<'NODE'
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const expected = execFileSync('git', ['ls-tree','-rz','--name-only','f405e370883f73a46aa28ab3d5daab823dd8ba0d','--','test'],
  { encoding: 'utf8' }).split('\0').filter(x => x.endsWith('.test.js')).sort()
const r = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
const names = r.testResults.map(s => s.name.slice(s.name.lastIndexOf('/test/') + 1)).sort()
const missing = expected.filter(x => !names.includes(x))
const extra = names.filter(x => !expected.includes(x))
const duplicates = names.filter((x,i) => i && names[i-1] === x)
console.log({ expected: expected.length, reported: names.length, missing, extra, duplicates })
for (const [k,v] of Object.entries(r)) {
  if (/^num.*(Tests|TestSuites)$/.test(k)) console.log(k,v)
}
for (const s of r.testResults) {
  for (const t of s.assertionResults) {
    if (t.status !== 'passed') console.log(t.status, path.basename(s.name), t.fullName)
  }
}
const exit = process.argv[3]
console.log('Jest exit', exit)
if (exit !== '0' || !r.success || r.wasInterrupted || expected.length !== 112 ||
    r.numTotalTestSuites !== expected.length || missing.length || extra.length ||
    duplicates.length || r.numFailedTests || r.numFailedTestSuites) process.exitCode = 1
NODE
```

## 历史记录 · 首次离线尝试

使用 `git archive` 在工作区内导出该提交，临时 HOME、TMPDIR 和 npm 缓存均与日常环境隔离。根目录原有依赖未重建。

| 检查 | 结果 |
| --- | --- |
| 测试清单 | 提交内有 112 个 `test/*.test.js` 文件。Jest 实际收集、通过、失败、跳过、待办的套件及用例数均未知 |
| 锁文件 | 两份锁文件逐字节一致。SHA-256 为 `36c9ca78739e63d0644521d1638dfeaba00cfa72253580ce21e6e4095fb017b8` |
| 离线依赖 | `npm ci --offline --ignore-scripts --no-audit --no-fund` 退出 1，首个错误为 `ENOTCACHED`，缺少 `zod@4.4.3`。另查默认 npm 缓存，366 个锁定下载地址中匹配 24 个，未找到 Jest 或 zod 条目。地址匹配仅用于诊断，不能等同于缺包数 |
| 隔离入口 | `node scripts/test-isolated.js --json --outputFile=…` 退出 1。[入口](scripts/test-isolated.js#L24) 解析 `jest/bin/jest` 时触发 `MODULE_NOT_FOUND`，未生成正式 JSON。锁定版本为 Jest 29.7.0 |
| 版本与构建 | 本地 CLI 和包版本均为 0.8.51。245 个 JS 文件通过 `node --check`。单独执行原生构建脚本并确认辅助程序可执行 |
| 发布包预演 | `npm pack --dry-run --offline --json` 通过。122 个文件，压缩 408,642 字节，解包 1,817,857 字节，npm shasum 为 `580ada8399495a256cd816f5aceb34cc576315db`。逐项核对源码与发布文档，包含 shrinkwrap、C 源码和编译脚本，无本地状态或已编译程序 |
| 验收边界 | 未验证实际安装升级、其他平台、真实 PTY 或设备联调。预演结果不证明已发布版本一致 |

### 首次 Node 补充检查

从 112 个文件中挑选 63 个，按文件启动独立 Node 进程，使用临时用户和状态目录。61 个文件共 693 条通过，2 个文件在加载时缺少 `ws`，49 个未尝试。每个文件只计最后一次运行。没有得到可确认的产品断言失败。

本轮通过临时适配代码将原文件中的测试注册、部分断言及函数模拟映射到 `node:test`、Node 断言和模拟函数。适配代码未写入仓库。该方法没有复现 Jest 的完整匹配、模块隔离和超时行为，结果仅供排查。后续比较以正式隔离脚本输出为准。

- `claude-adapter` 和 `platform-profile` 首轮遇到适配器缺少匹配器。补齐后分别通过 15 和 4 条。
- `node-pty-install` 首轮通过 7 条后，事件循环提前结束，余下 3 条被取消。[探测计时器](src/terminal-capabilities.js#L111) 调用了 `unref()`。给测试进程保留 500 毫秒活动计时器后 10 条通过，产品代码与 100 毫秒探测参数均未变。正式回归须再核对这一项。
- `cclink-studio-remote` 经 `src/cclink-studio-remote.js`、`paired-client-sync` 经 `src/im-client.js` 加载 `ws` 失败。锁定版本为 8.21.0，未以其他版本代替。

## 112 个测试文件

正式 Jest 列依次表示通过、失败、跳过。历史 Node 列仅用于追溯早期离线排查，不计入正式结果。

| 文件 | 首轮 Jest | 第二轮 Jest | 历史 Node |
| --- | --- | --- | --- |
| [acp-app-integration](test/acp-app-integration.test.js) | 1 / 0 / 0 | 1 / 0 / 0 | 未执行 |
| [acp-bridge](test/acp-bridge.test.js) | 68 / 0 / 0 | 68 / 0 / 0 | 未执行 |
| [acp-cli](test/acp-cli.test.js) | 5 / 0 / 0 | 5 / 0 / 0 | 5 通过 |
| [acp-runtime-catalog](test/acp-runtime-catalog.test.js) | 9 / 0 / 0 | 9 / 0 / 0 | 9 通过 |
| [agent-architecture-guard](test/agent-architecture-guard.test.js) | 14 / 0 / 0 | 14 / 0 / 0 | 未执行 |
| [agent-maintenance-service](test/agent-maintenance-service.test.js) | 8 / 0 / 0 | 8 / 0 / 0 | 未执行 |
| [agent-message-catalog](test/agent-message-catalog.test.js) | 3 / 0 / 0 | 3 / 0 / 0 | 3 通过 |
| [agent-message-router](test/agent-message-router.test.js) | 47 / 0 / 0 | 47 / 0 / 0 | 未执行 |
| [agent-probe](test/agent-probe.test.js) | 4 / 0 / 0 | 4 / 0 / 0 | 4 通过 |
| [cclink-studio-remote](test/cclink-studio-remote.test.js) | 34 / 0 / 0 | 34 / 0 / 0 | 缺少 ws，未加载 |
| [claude-adapter](test/claude-adapter.test.js) | 15 / 0 / 0 | 15 / 0 / 0 | 15 通过 |
| [claude-bridge](test/claude-bridge.test.js) | 105 / 0 / 0 | 105 / 0 / 0 | 未执行 |
| [claude-env](test/claude-env.test.js) | 7 / 0 / 0 | 7 / 0 / 0 | 7 通过 |
| [claude-protocol-fixtures](test/claude-protocol-fixtures.test.js) | 2 / 0 / 0 | 2 / 0 / 0 | 2 通过 |
| [claude-protocol-probe-script](test/claude-protocol-probe-script.test.js) | 2 / 0 / 0 | 2 / 0 / 0 | 2 通过 |
| [claude-sdk-app-fixtures](test/claude-sdk-app-fixtures.test.js) | 7 / 0 / 0 | 7 / 0 / 0 | 未执行 |
| [claude-sdk-bridge](test/claude-sdk-bridge.test.js) | 51 / 1 / 0 | 52 / 0 / 0 | 未执行 |
| [claude-session-service](test/claude-session-service.test.js) | 12 / 0 / 0 | 12 / 0 / 0 | 未执行 |
| [claude-timeout](test/claude-timeout.test.js) | 11 / 1 / 0 | 12 / 0 / 0 | 未执行 |
| [client-handler](test/client-handler.test.js) | 18 / 0 / 0 | 18 / 0 / 0 | 未执行 |
| [codex-bridge-fixtures](test/codex-bridge-fixtures.test.js) | 18 / 0 / 0 | 18 / 0 / 0 | 18 通过 |
| [codex-jsonl](test/codex-jsonl.test.js) | 7 / 0 / 0 | 7 / 0 / 0 | 7 通过 |
| [config](test/config.test.js) | 23 / 0 / 0 | 23 / 0 / 0 | 未执行 |
| [daemon-protocol-state](test/daemon-protocol-state.test.js) | 4 / 0 / 0 | 4 / 0 / 0 | 4 通过 |
| [daemon-safety](test/daemon-safety.test.js) | 7 / 0 / 0 | 7 / 0 / 0 | 7 通过 |
| [doctor](test/doctor.test.js) | 23 / 0 / 0 | 23 / 0 / 0 | 未执行 |
| [e2ee-bootstrap](test/e2ee-bootstrap.test.js) | 4 / 0 / 0 | 4 / 0 / 0 | 未执行 |
| [e2ee-key-store](test/e2ee-key-store.test.js) | 23 / 0 / 0 | 23 / 0 / 0 | 未执行 |
| [e2ee-protocol](test/e2ee-protocol.test.js) | 4 / 0 / 0 | 4 / 0 / 0 | 4 通过 |
| [e2ee-transport](test/e2ee-transport.test.js) | 36 / 0 / 0 | 36 / 0 / 0 | 未执行 |
| [env-cli](test/env-cli.test.js) | 4 / 0 / 0 | 4 / 0 / 0 | 4 通过 |
| [event-handlers](test/event-handlers.test.js) | 36 / 0 / 0 | 36 / 0 / 0 | 未执行 |
| [external-node-pty-upgrade](test/external-node-pty-upgrade.test.js) | 2 / 0 / 0 | 2 / 0 / 0 | 2 通过 |
| [file-mutation-executor-closure](test/file-mutation-executor-closure.test.js) | 35 / 0 / 0 | 35 / 0 / 0 | 35 通过 |
| [file-mutation-executor-crash](test/file-mutation-executor-crash.test.js) | 4 / 0 / 0 | 4 / 0 / 0 | 4 通过 |
| [file-mutation-executor](test/file-mutation-executor.test.js) | 41 / 0 / 0 | 41 / 0 / 0 | 41 通过 |
| [file-mutation-fingerprint](test/file-mutation-fingerprint.test.js) | 20 / 0 / 0 | 20 / 0 / 0 | 20 通过 |
| [file-mutation-platform-adapter](test/file-mutation-platform-adapter.test.js) | 10 / 0 / 0 | 10 / 0 / 0 | 未执行 |
| [file-mutation-route](test/file-mutation-route.test.js) | 21 / 0 / 0 | 21 / 0 / 0 | 未执行 |
| [file-mutation-state-store-closure](test/file-mutation-state-store-closure.test.js) | 73 / 0 / 0 | 73 / 0 / 0 | 73 通过 |
| [file-mutation-state-store-crash](test/file-mutation-state-store-crash.test.js) | 110 / 0 / 0 | 110 / 0 / 0 | 110 通过 |
| [file-mutation-state-store](test/file-mutation-state-store.test.js) | 34 / 0 / 0 | 34 / 0 / 0 | 34 通过 |
| [file-mutation-transfer-manager](test/file-mutation-transfer-manager.test.js) | 12 / 0 / 0 | 12 / 0 / 0 | 12 通过 |
| [file-service](test/file-service.test.js) | 85 / 1 / 0 | 86 / 0 / 0 | 未执行 |
| [glm-proxy-route](test/glm-proxy-route.test.js) | 10 / 0 / 0 | 10 / 0 / 0 | 未执行 |
| [glm-proxy-service](test/glm-proxy-service.test.js) | 7 / 0 / 0 | 7 / 0 / 0 | 未执行 |
| [host-env](test/host-env.test.js) | 5 / 0 / 0 | 5 / 0 / 0 | 5 通过 |
| [im-client](test/im-client.test.js) | 75 / 0 / 0 | 75 / 0 / 0 | 未执行 |
| [im-payload-budget](test/im-payload-budget.test.js) | 17 / 0 / 0 | 17 / 0 / 0 | 17 通过 |
| [image-downloader](test/image-downloader.test.js) | 21 / 0 / 0 | 21 / 0 / 0 | 未执行 |
| [kimi-runtime](test/kimi-runtime.test.js) | 9 / 0 / 0 | 9 / 0 / 0 | 9 通过 |
| [log-rotation](test/log-rotation.test.js) | 5 / 0 / 0 | 5 / 0 / 0 | 未执行 |
| [logs-cli](test/logs-cli.test.js) | 5 / 0 / 0 | 5 / 0 / 0 | 5 通过 |
| [markdown-file-service](test/markdown-file-service.test.js) | 8 / 0 / 0 | 8 / 0 / 0 | 8 通过 |
| [message-guard](test/message-guard.test.js) | 5 / 0 / 0 | 5 / 0 / 0 | 5 通过 |
| [message-routing-null-session](test/message-routing-null-session.test.js) | 4 / 0 / 0 | 4 / 0 / 0 | 未执行 |
| [message-routing](test/message-routing.test.js) | 50 / 0 / 0 | 50 / 0 / 0 | 未执行 |
| [node-pty-install](test/node-pty-install.test.js) | 10 / 0 / 0 | 10 / 0 / 0 | 10 通过 |
| [npm-maintenance](test/npm-maintenance.test.js) | 5 / 0 / 0 | 5 / 0 / 0 | 5 通过 |
| [npm-package](test/npm-package.test.js) | 2 / 0 / 0 | 2 / 0 / 0 | 2 通过 |
| [npm-prefix](test/npm-prefix.test.js) | 5 / 0 / 0 | 5 / 0 / 0 | 5 通过 |
| [npm-upgrade](test/npm-upgrade.test.js) | 10 / 0 / 0 | 10 / 0 / 0 | 未执行 |
| [optional-node-pty-package](test/optional-node-pty-package.test.js) | 1 / 0 / 0 | 1 / 0 / 0 | 未执行 |
| [pair-command](test/pair-command.test.js) | 2 / 0 / 0 | 2 / 0 / 0 | 2 通过 |
| [paired-client-sync](test/paired-client-sync.test.js) | 1 / 0 / 0 | 1 / 0 / 0 | 缺少 ws，未加载 |
| [ping-cli](test/ping-cli.test.js) | 3 / 0 / 0 | 3 / 0 / 0 | 3 通过 |
| [platform-profile](test/platform-profile.test.js) | 4 / 0 / 0 | 4 / 0 / 0 | 4 通过 |
| [process-queue](test/process-queue.test.js) | 12 / 0 / 0 | 12 / 0 / 0 | 12 通过 |
| [protocol-compat](test/protocol-compat.test.js) | 8 / 0 / 0 | 8 / 0 / 0 | 8 通过 |
| [pty-doctor](test/pty-doctor.test.js) | 2 / 0 / 0 | 2 / 0 / 0 | 2 通过 |
| [push-options](test/push-options.test.js) | 4 / 0 / 0 | 4 / 0 / 0 | 4 通过 |
| [remote-workspace-session](test/remote-workspace-session.test.js) | 31 / 0 / 0 | 31 / 0 / 0 | 未执行 |
| [reset-command](test/reset-command.test.js) | 4 / 0 / 0 | 4 / 0 / 0 | 4 通过 |
| [runtime-chaos](test/runtime-chaos.test.js) | 5 / 0 / 0 | 5 / 0 / 0 | 未执行 |
| [runtime-cli-blackbox](test/runtime-cli-blackbox.test.js) | 4 / 0 / 0 | 4 / 0 / 0 | 4 通过 |
| [runtime-cli](test/runtime-cli.test.js) | 4 / 0 / 0 | 4 / 0 / 0 | 4 通过 |
| [runtime-control-routing](test/runtime-control-routing.test.js) | 8 / 0 / 0 | 8 / 0 / 0 | 未执行 |
| [runtime-discovery-boundary](test/runtime-discovery-boundary.test.js) | 3 / 0 / 0 | 3 / 0 / 0 | 未执行 |
| [runtime-permission-profile](test/runtime-permission-profile.test.js) | 4 / 0 / 0 | 4 / 0 / 0 | 4 通过 |
| [runtime-registry-hot-path](test/runtime-registry-hot-path.test.js) | 17 / 0 / 0 | 17 / 0 / 0 | 未执行 |
| [runtime-registry-integration](test/runtime-registry-integration.test.js) | 18 / 0 / 0 | 18 / 0 / 0 | 未执行 |
| [runtime-registry](test/runtime-registry.test.js) | 12 / 0 / 0 | 12 / 0 / 0 | 未执行 |
| [runtime-tool-id-map](test/runtime-tool-id-map.test.js) | 6 / 0 / 0 | 6 / 0 / 0 | 6 通过 |
| [runtime](test/runtime.test.js) | 33 / 0 / 0 | 33 / 0 / 0 | 未执行 |
| [security](test/security.test.js) | 50 / 0 / 0 | 50 / 0 / 0 | 未执行 |
| [seq-provisioning](test/seq-provisioning.test.js) | 17 / 0 / 0 | 17 / 0 / 0 | 17 通过 |
| [seq-store](test/seq-store.test.js) | 64 / 0 / 0 | 64 / 0 / 0 | 64 通过 |
| [session-cli](test/session-cli.test.js) | 4 / 0 / 0 | 4 / 0 / 0 | 4 通过 |
| [session-lifecycle](test/session-lifecycle.test.js) | 3 / 0 / 0 | 3 / 0 / 0 | 3 通过 |
| [session-store-crash](test/session-store-crash.test.js) | 4 / 0 / 0 | 4 / 0 / 0 | 4 通过 |
| [session-store-durability](test/session-store-durability.test.js) | 22 / 0 / 0 | 22 / 0 / 0 | 未执行 |
| [session-store](test/session-store.test.js) | 18 / 0 / 0 | 18 / 0 / 0 | 未执行 |
| [sessions-with-titles](test/sessions-with-titles.test.js) | 3 / 0 / 0 | 3 / 0 / 0 | 3 通过 |
| [single-stage-pairing](test/single-stage-pairing.test.js) | 8 / 0 / 0 | 8 / 0 / 0 | 未执行 |
| [skill-inventory](test/skill-inventory.test.js) | 2 / 0 / 0 | 2 / 0 / 0 | 2 通过 |
| [skill-manager](test/skill-manager.test.js) | 4 / 0 / 0 | 4 / 0 / 0 | 4 通过 |
| [skill-probe](test/skill-probe.test.js) | 4 / 0 / 0 | 4 / 0 / 0 | 4 通过 |
| [status-cli](test/status-cli.test.js) | 4 / 0 / 0 | 4 / 0 / 0 | 4 通过 |
| [stream-buffer](test/stream-buffer.test.js) | 5 / 0 / 0 | 5 / 0 / 0 | 5 通过 |
| [support-bundle-cli](test/support-bundle-cli.test.js) | 5 / 0 / 0 | 5 / 0 / 0 | 5 通过 |
| [terminal-bridge](test/terminal-bridge.test.js) | 6 / 0 / 0 | 6 / 0 / 0 | 6 通过 |
| [test-transport-blackbox](test/test-transport-blackbox.test.js) | 21 / 0 / 1 | 22 / 0 / 0 | 未执行 |
| [tool-approval-dedupe](test/tool-approval-dedupe.test.js) | 4 / 0 / 0 | 4 / 0 / 0 | 4 通过 |
| [usage-integration](test/usage-integration.test.js) | 7 / 0 / 0 | 7 / 0 / 0 | 未执行 |
| [usage](test/usage.test.js) | 9 / 0 / 0 | 9 / 0 / 0 | 9 通过 |
| [user-text-image-lifecycle](test/user-text-image-lifecycle.test.js) | 10 / 0 / 0 | 10 / 0 / 0 | 未执行 |
| [user-text-route](test/user-text-route.test.js) | 17 / 0 / 0 | 17 / 0 / 0 | 未执行 |
| [utility-worker-supervisor](test/utility-worker-supervisor.test.js) | 43 / 1 / 0 | 44 / 0 / 0 | 未执行 |
| [workspace-discovery](test/workspace-discovery.test.js) | 6 / 0 / 0 | 6 / 0 / 0 | 未执行 |
| [workspace-pty-integration](test/workspace-pty-integration.test.js) | 0 / 0 / 2 | 2 / 0 / 0 | 未执行 |
| [workspace-pty-manager](test/workspace-pty-manager.test.js) | 31 / 1 / 0 | 32 / 0 / 0 | 未执行 |
| [workspace-pty-routing](test/workspace-pty-routing.test.js) | 5 / 0 / 0 | 5 / 0 / 0 | 5 通过 |
