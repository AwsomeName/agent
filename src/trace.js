// 请求级 traceId：贯穿一次入站请求的所有出站 IM/HTTP 调用 + 日志。
// 用 AsyncLocalStorage，业务代码不用层层传参；跨 hop 时 sendCustomMessage /
// callCloudFunction 会把当前 traceId 带上，云函数侧也生成/回传，形成跨层链路。
const { AsyncLocalStorage } = require('async_hooks');
const crypto = require('crypto');

const als = new AsyncLocalStorage();

// 在入站请求边界调用：data 里有 trace_id 就沿用（跨 hop 续链），没有则生成。
// 两种用法：
//  - startTrace(id, fn)：把整段逻辑包进闭包，上下文随 fn 自动传播
//  - enterWithTrace(id)：在 handler 顶部同步设上下文，后续 await/出站都带上
//    （适合含多个 early return 的 handler，无需重排主体）
function startTrace(traceId, fn) {
  const id = (traceId && typeof traceId === 'string') ? traceId : crypto.randomUUID();
  return als.run({ traceId: id }, fn);
}

function enterWithTrace(traceId) {
  const id = (traceId && typeof traceId === 'string') ? traceId : crypto.randomUUID();
  als.enterWith({ traceId: id });
}

// 业务代码/出站调用读取当前 traceId；无上下文时返回 undefined（不强制）
function getTraceId() {
  const store = als.getStore();
  return store ? store.traceId : undefined;
}

module.exports = { startTrace, enterWithTrace, getTraceId };
