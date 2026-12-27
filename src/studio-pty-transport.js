const { PTY_PROTOCOL_VERSION } = require('./workspace-pty-manager');
const { REMOTE_ERROR_CODES: codes, RemoteProtocolError } = require('./remote-protocol');

const PTY_API = Object.freeze({
  base_path: '/cclink-studio/v1/terminal/pty',
  pty_protocol_version: PTY_PROTOCOL_VERSION,
  scope: 'terminal:pty',
  post: ['open', 'attach', 'input', 'resize', 'signal', 'keepalive', 'close'],
  get: ['events'],
  events_content_type: 'text/event-stream',
});

const PTY_ROUTES = Object.fromEntries(['post', 'get'].flatMap(method =>
  PTY_API[method].map(name => [
    `${method.toUpperCase()} ${PTY_API.base_path}/${name}`, `terminal.pty.${name}`,
  ])
));

function ptyError(code, message) {
  const details = { pty_code: code };
  switch (code) {
    case 'TERMINAL_PTY_UNAVAILABLE':
    case 'TERMINAL_DELIVERY_RETRY_REQUIRED':
      return new RemoteProtocolError(codes.TERMINAL_PTY_UNAVAILABLE, message, details, 503);
    case 'TERMINAL_FORBIDDEN':
    case 'SESSION_FORBIDDEN':
      return new RemoteProtocolError(codes.TERMINAL_DENIED, message, details, 403);
    case 'WORKSPACE_DENIED':
    case 'WORKSPACE_MISMATCH':
      return new RemoteProtocolError(codes.PATH_DENIED, message, details, 403);
    case 'TERMINAL_NOT_FOUND':
    case 'SESSION_NOT_FOUND':
    case 'WORKSPACE_NOT_FOUND':
      return new RemoteProtocolError(codes.NOT_FOUND, message, details, 404);
    case 'TERMINAL_LIMIT_REACHED':
    case 'TERMINAL_OUTPUT_BACKPRESSURE':
      return new RemoteProtocolError(codes.CAPABILITY_DENIED, message, details, 429);
    case 'TERMINAL_CONFLICT':
    case 'TERMINAL_ATTACH_IN_PROGRESS':
    case 'TERMINAL_NOT_READY':
    case 'TERMINAL_LEASE_EXPIRED':
      return new RemoteProtocolError(codes.CONFLICT, message, details, 409);
    default:
      return new RemoteProtocolError(codes.BAD_REQUEST, message, details, 400);
  }
}

function ptyEvent(type, payload) {
  // Studio PTYs are standalone. This id does not bind a runtime/chat session.
  return { type, session_id: payload.terminal_id, ...payload };
}

class StudioPtyTransport {
  constructor() {
    this.subscribers = new Set();
  }

  sendCustomMessage(clientId, type, payload) {
    const event = ptyEvent(type, payload);
    for (const stream of this.subscribers) {
      if (stream.clientId !== clientId) continue;
      if (stream.terminalId && stream.terminalId !== event.terminal_id) continue;
      stream.write(event);
      if (stream.terminalId && type === 'terminal_pty_exit') stream.close();
    }
  }

  // Called synchronously at the manager's attach acknowledgement, before
  // it resumes live delivery. No per-subscriber replay queue is needed.
  subscribe({ req, res, start, write }, principal, response, replay) {
    if (req.aborted || req.socket?.destroyed || !start()) return;
    const stream = {
      clientId: principal.clientId,
      terminalId: response.terminal_id,
      write: event => {
        // Allow a full bounded replay, but disconnect stalled readers
        // instead of blocking another subscriber or accumulating output.
        if (res.writableLength > 512 * 1024) res.destroy();
        if (!write(event)) close();
      },
      close,
    };
    const subscribers = this.subscribers;
    let expiry;
    function close() {
      if (!subscribers.delete(stream)) return;
      clearTimeout(expiry);
      req.off('close', requestClosed);
      res.off('close', close);
      if (!res.destroyed && !res.writableEnded) {
        res.shouldKeepAlive = false;
        res.end();
      }
    }
    function requestClosed() {
      // Node also emits request close on completion of a normal GET.
      if (!req.complete || req.socket?.destroyed) close();
    }
    function expire() {
      const remaining = principal.expiresAt - Date.now();
      if (remaining <= 0) return close();
      expiry = setTimeout(expire, Math.min(remaining, 2147483647));
      expiry.unref?.();
    }
    subscribers.add(stream);
    req.once('close', requestClosed);
    res.once('close', close);
    if (principal.expiresAt) expire();
    stream.write({ type: 'ready', ...response });
    for (const event of replay) stream.write(event);
  }

  close() {
    for (const stream of this.subscribers) stream.close();
  }
}

module.exports = { PTY_API, PTY_ROUTES, ptyError, ptyEvent, StudioPtyTransport };
