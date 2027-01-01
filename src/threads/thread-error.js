class ThreadError extends Error {
  constructor(code, message = code, retryable = false, data = {}) {
    super(message);
    this.name = 'ThreadError';
    this.code = code;
    this.retryable = retryable;
    this.data = data;
  }
}

const messages = {
  HOST_UNAVAILABLE: 'CodexHost Web 服务不可用',
  HOST_UNSUPPORTED: 'CodexHost 缺少所需功能',
  BAD_REQUEST: '请求参数无效',
  WORKSPACE_DENIED: '无法访问项目目录',
  THREAD_NOT_FOUND: '项目中没有此会话',
  THREAD_READ_ONLY: '此会话当前只能查看',
  TAKEOVER_REQUIRED: '请确认其他程序已停止使用此会话',
  THREAD_BUSY: '当前轮次正在运行，未插入消息',
  TURN_CHANGED: '任务已进入下一轮',
  TURN_ENDED: '该轮次已结束',
  INTERACTION_CLOSED: '请求已处理或失效',
  OUTCOME_UNKNOWN: '请重新打开会话核对结果，避免重复执行',
  UNSUPPORTED: '当前会话不支持此操作',
  INTERNAL: '读取会话时出错',
};

function fail(code, data, retryable = ['HOST_UNAVAILABLE', 'THREAD_BUSY'].includes(code)) {
  throw new ThreadError(code, messages[code], retryable, data);
}

function requireValue(condition, code = 'BAD_REQUEST') {
  if (!condition) fail(code);
}

module.exports = { ThreadError, fail, requireValue };
