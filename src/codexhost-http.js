const http = require('http');
const https = require('https');

// Never carry upstream diagnostics across this boundary.
function rejected(message, status, code) {
  const error = new Error(message);
  error.status = status;
  if (Number.isSafeInteger(code)) error.code = code;
  return error;
}

async function rejection(res) {
  let code;
  try {
    let raw = '';
    res.setEncoding('utf8');
    for await (const chunk of res) {
      raw += chunk;
      if (raw.length > 65536) break;
    }
    code = JSON.parse(raw).error?.code;
  } catch { /* Not a JSON-RPC error. */ }
  return rejected('CodexHost rejected request', res.statusCode, code);
}

// Only local agent-to-host traffic. Do not follow redirects or return upstream
// error bodies (which may contain prompts, credentials or private paths).
function request(endpoint, route, body, signal) {
  const url = new URL(route, endpoint.url);
  const client = url.protocol === 'https:' ? https : http;
  const data = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = client.request(url, {
      agent: false,
      method: data === null ? 'GET' : 'POST',
      signal,
      headers: {
        Authorization: `Bearer ${endpoint.token}`,
        Origin: url.origin,
        ...(data === null ? {} : {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
        }),
      },
    }, res => {
      // Node 16 can detach the request's AbortSignal after headers arrive.
      // Keep the response (including a silent NDJSON iterator) cancellable.
      if (signal) {
        const stopReading = () => res.destroy();
        res.once('close', () => signal.removeEventListener('abort', stopReading));
        if (signal.aborted) stopReading();
        else signal.addEventListener('abort', stopReading, { once: true });
      }
      if (res.statusCode !== 200) {
        if (data === null) {
          res.destroy();
          reject(rejected('CodexHost rejected request', res.statusCode));
        } else rejection(res).then(reject);
        return;
      }
      resolve(res);
    });
    // Bound a stalled HTTP exchange, never the duration of a running turn.
    if (data !== null) req.setTimeout(30000, () => req.destroy(new Error('CodexHost HTTP timeout')));
    req.on('error', () => reject(new Error('CodexHost transport unavailable')));
    req.end(data);
  });
}

async function post(endpoint, route, body, signal) {
  const res = await request(endpoint, route, body, signal);
  let raw = '';
  res.setEncoding('utf8');
  for await (const part of res) {
    raw += part;
    if (raw.length > 32 * 1024 * 1024) throw new Error('Oversized CodexHost response');
  }
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error('Malformed CodexHost response'); }
  if (!data || data.error) throw rejected('CodexHost operation failed', 200, data?.error?.code);
  // External HTTP returns the object directly, including thread/read's own result.
  return route.startsWith('/api/ch/') ? data.result : data;
}

async function* frames(res) {
  res.setEncoding('utf8');
  let pending = '';
  for await (const chunk of res) {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    if (Buffer.byteLength(pending) > 1024 * 1024) throw new Error('Oversized CodexHost frame');
    for (const line of lines) {
      if (Buffer.byteLength(line) > 1024 * 1024) throw new Error('Oversized CodexHost frame');
      if (!line.trim()) {
        yield { type: 'heartbeat' };
        continue;
      }
      try {
        const frame = JSON.parse(line);
        if (frame?.type) yield frame;
      } catch { /* Ignore malformed notifications. Snapshots are authoritative. */ }
    }
  }
}

// The timeout only covers establishing the subscription, never the turn.
async function openEvents(endpoint, signal, timeoutMs = 3000) {
  const controller = new AbortController();
  const close = () => controller.abort();
  if (signal?.aborted) close();
  signal?.addEventListener('abort', close, { once: true });
  const timer = setTimeout(close, timeoutMs);
  try {
    const res = await request(endpoint, '/api/ch/v1/events', undefined, controller.signal);
    // Lost heartbeats trigger snapshot recovery, never a turn timeout.
    res.setTimeout(45000, close);
    res.once('close', () => signal?.removeEventListener('abort', close));
    const events = frames(res);
    const { value } = await events.next();
    if (value?.type !== 'hello' || !value.cursor?.epoch) throw new Error('Missing CodexHost hello');
    return { events, close, epoch: value.cursor.epoch };
  } catch (error) {
    close();
    signal?.removeEventListener('abort', close);
    throw rejected('CodexHost events unavailable', error.status, error.code);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { openEvents, post };
