// Agent 日志上报：采集本进程 error/warn 日志 → 采样 + 脱敏 → 批量转发到云函数 agentLog handler。
// 安全：CLS 写密钥留在服务端，本模块只把日志交给云函数，不直接碰 CLS（密钥不下发到用户机器）。
// 防风暴：每分钟采集上限，单批上限；flush 失败静默且绝不再打日志（防递归）。
const config = require('./config');
const { getTraceId } = require('./trace');

let AGENT_VERSION = 'unknown';
try { AGENT_VERSION = require('../package.json').version; } catch (e) {}

const MAX_BATCH = 50;
const FLUSH_INTERVAL_MS = 60 * 1000;   // 每 60s 定时 flush 一次
const PER_MINUTE_CAP = 30;             // 每分钟最多采集 30 条（采样上限，控成本）

let _buffer = [];
let _sentThisMinute = 0;
let _minuteStart = 0;
let _timer = null;
let _flushSoonTimer = null;
let _cfg = null; // { agentUserID, tcbEnv }

// 脱敏：抹掉用户名路径、token/密钥片段，避免隐私/凭证进 CLS
function sanitize(input) {
  let s = (typeof input === 'string') ? input : String(input);
  s = s.replace(/\/Users\/[^/\s"']+/g, '/Users/***');
  s = s.replace(/\/home\/[^/\s"']+/g, '/home/***');
  s = s.replace(/C:\\Users\\[^\\\s"']+/g, 'C:\\Users\\***');
  s = s.replace(/(token|secret|password|passwd|apikey|api_key|authorization)["']?\s*[:=]\s*"?[^\s"',}]+/gi, '$1=***');
  if (s.length > 4000) s = s.slice(0, 4000) + '…[truncated]';
  return s;
}

// 采集一条 error/warn 日志。绝不调用 console.*（否则与 console patch 互相递归）。
function collect(level, msg, extra) {
  if (!_cfg) return; // 未 start，不采集
  const now = Date.now();
  if (_minuteStart === 0) _minuteStart = now;
  if (now - _minuteStart > 60000) { _minuteStart = now; _sentThisMinute = 0; }
  const forceCollect = level === 'ERROR' || level === 'WARN' || extra?.critical === true;
  if (_sentThisMinute >= PER_MINUTE_CAP && !forceCollect) return; // 触顶采样，丢弃
  if (!forceCollect) _sentThisMinute++;

  const entry = {
    ts: new Date(now).toISOString(),
    level,
    msg: sanitize(msg),
    traceId: getTraceId() || '',
  };
  if (extra && typeof extra === 'object') {
    for (const k of Object.keys(extra)) {
      if (['msg', 'level', 'traceId', 'flushSoon'].includes(k)) continue;
      const v = extra[k];
      if (v != null) entry[k] = sanitize(v);
    }
  }
  _buffer.push(entry);
  if (_buffer.length >= MAX_BATCH) {
    flush().catch(() => {});
  } else if (extra?.flushSoon === true) {
    scheduleFlushSoon();
  }
}

function scheduleFlushSoon() {
  if (_flushSoonTimer) return;
  _flushSoonTimer = setTimeout(() => {
    _flushSoonTimer = null;
    flush().catch(() => {});
  }, 1500);
  _flushSoonTimer.unref();
}

// 把当前缓冲区推送到云函数。失败静默（不打日志，防递归/防风暴）。
async function flush() {
  if (!_cfg || _buffer.length === 0) return;
  const batch = _buffer.splice(0, Math.min(_buffer.length, MAX_BATCH));
  try {
    const cached = config.readCachedCredentials();
    const renew_token = cached && cached.renew_token;
    if (!renew_token) return; // 没凭证就不报，等配对后自然有
    await config.callCloudFunction('agentLog', {
      agent_im_user_id: _cfg.agentUserID,
      renew_token,
      agent_version: AGENT_VERSION,
      logs: batch,
    }, _cfg.tcbEnv);
  } catch (e) {
    // 上报失败：静默丢弃，避免日志上报自身的错误再被采集（递归）
  }
}

function start(cfg) {
  _cfg = cfg;
  _minuteStart = Date.now();
  if (_timer) clearInterval(_timer);
  _timer = setInterval(() => { flush().catch(() => {}); }, FLUSH_INTERVAL_MS);
  _timer.unref(); // 不阻止进程退出
}

async function stop() {
  if (_timer) { clearInterval(_timer); _timer = null; }
  if (_flushSoonTimer) { clearTimeout(_flushSoonTimer); _flushSoonTimer = null; }
  await flush().catch(() => {});
}

module.exports = { start, stop, collect, flush };
