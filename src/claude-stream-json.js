const { redactCredentials } = require('./redact-credentials');
const crypto = require('crypto');
const logUploader = require('./log-uploader');
const { controlAccepted, controlRejected } = require('./control-result');

function parseClaudeEventLine(line, { requestId, traceId, sessionID, msgID } = {}) {
  try {
    return JSON.parse(line);
  } catch {
    // JSON.parse errors may quote arbitrary input. Retain only a known event type.
    const type = /^\s*\{\s*"type"\s*:\s*"(result|system|assistant|user|error|control_request|stream_event)"/.exec(line)?.[1];
    const raw = String(line || '').trim();
    const rawBytes = Buffer.byteLength(raw, 'utf8');
    const rawHash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
    console.error('[Bridge] Failed to parse Claude event JSON:', 'Malformed JSON', `bytes=${rawBytes}`, `hash=${rawHash}`);
    logUploader.collect('ERROR', '[ChatTrace] claude_event_parse_failed', {
      tag: 'ChatTrace',
      request_id: requestId || '',
      trace_id: traceId || '',
      session_id: sessionID || '',
      msg_id: msgID || '',
      error: 'Malformed JSON',
      raw_bytes: rawBytes,
      raw_hash: rawHash,
      raw_prefix: type ? JSON.stringify({ type }) : '',
      critical: true,
      flushSoon: true,
    });
    return null;
  }
}

function serializeEvent(msg) {
  return JSON.stringify(msg) + '\n';
}

function writeToStdin(proc, msg) {
  try {
    if (!proc?.stdin?.writable) return false;
    proc.stdin.write(serializeEvent(msg));
    return true;
  } catch (e) {
    console.error('[Bridge] stdin write failed:', redactCredentials(e.message));
    return false;
  }
}

function controlResponseEvent(requestId, response) {
  const controlResponse = { ...(response || {}) };
  if (controlResponse.behavior === 'allow' && controlResponse.updatedInput === undefined) {
    controlResponse.updatedInput = {};
  }
  if (controlResponse.behavior === 'deny' && typeof controlResponse.message !== 'string') {
    controlResponse.message = 'Tool execution denied';
  }
  return {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: requestId,
      response: controlResponse,
    },
  };
}

function sendControlResponseCommitted(proc, requestId, response) {
  if (!requestId) {
    return Promise.resolve(controlRejected(
      'CONTROL_RESPONSE_WRITE_FAILED',
      'Control request id is missing.'
    ));
  }
  if (!proc?.stdin?.writable) {
    return Promise.resolve(controlRejected(
      'CONTROL_STDIN_NOT_WRITABLE',
      'Claude stdin is not writable.'
    ));
  }

  const line = serializeEvent(controlResponseEvent(requestId, response));

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish(controlRejected(
        'CONTROL_RESPONSE_WRITE_FAILED',
        'Timed out while writing control_response to Claude stdin.',
        true
      ));
    }, 500);
    timer.unref?.();

    try {
      if (proc.stdin.write.length >= 2) {
        proc.stdin.write(line, (error) => {
          if (error) {
            console.error('[Bridge] control_response write failed:', redactCredentials(error.message));
            finish(controlRejected(
              'CONTROL_RESPONSE_WRITE_FAILED',
              redactCredentials(error.message),
              true
            ));
            return;
          }
          finish(controlAccepted());
        });
      } else {
        proc.stdin.write(line);
        finish(controlAccepted());
      }
    } catch (error) {
      console.error('[Bridge] control_response write failed:', redactCredentials(error.message));
      finish(controlRejected(
        'CONTROL_RESPONSE_WRITE_FAILED',
        redactCredentials(error.message),
        true
      ));
    }
  });
}

module.exports = {
  parseClaudeEventLine,
  writeToStdin,
  controlResponseEvent,
  sendControlResponseCommitted,
};
