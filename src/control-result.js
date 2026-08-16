function controlAccepted(extra = {}) {
  return {
    ok: true,
    delivered: true,
    code: 'CONTROL_ACCEPTED',
    retryable: false,
    ...extra,
  };
}

function controlRejected(code, message = '', retryable = false, extra = {}) {
  return {
    ok: false,
    delivered: false,
    code: code || 'CONTROL_NOT_PENDING',
    message,
    retryable,
    ...extra,
  };
}

function normalizeControlResult(value, fallbackCode = 'CONTROL_NOT_PENDING') {
  if (value && typeof value === 'object' && typeof value.ok === 'boolean') {
    return {
      delivered: value.ok,
      retryable: false,
      ...value,
    };
  }
  return value === true
    ? controlAccepted()
    : controlRejected(fallbackCode);
}

module.exports = {
  controlAccepted,
  controlRejected,
  normalizeControlResult,
};
