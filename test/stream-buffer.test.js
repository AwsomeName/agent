const {
  StreamBuffer,
  splitByUTF8Bytes,
  MAX_CHUNK_BYTES,
} = require('../src/stream-buffer');

describe('StreamBuffer', () => {
  test('splits large ASCII output below the IM payload budget', async () => {
    const sent = [];
    const buffer = new StreamBuffer(async (chunk) => sent.push(chunk), 0);
    const text = 'a'.repeat(MAX_CHUNK_BYTES * 2 + 123);

    buffer.append(text);
    await buffer.end();

    expect(sent.join('')).toBe(text);
    expect(sent.length).toBe(3);
    expect(sent.every((chunk) => Buffer.byteLength(chunk, 'utf8') <= MAX_CHUNK_BYTES)).toBe(true);
  });

  test('splits multibyte output without breaking Unicode characters', () => {
    const text = '诸葛亮'.repeat(3000);
    const chunks = splitByUTF8Bytes(text);

    expect(chunks.join('')).toBe(text);
    expect(chunks.every((chunk) => Buffer.byteLength(chunk, 'utf8') <= MAX_CHUNK_BYTES)).toBe(true);
  });

  test('preserves unsent chunks when a send fails', async () => {
    const sent = [];
    let failures = 1;
    const buffer = new StreamBuffer(async (chunk) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('temporary failure');
      }
      sent.push(chunk);
    }, 0);
    const text = '回复'.repeat(5000);

    buffer.append(text);
    await buffer.flush();
    expect(buffer.buffer).toBe(text);

    await buffer.end();
    expect(sent.join('')).toBe(text);
  });

  test('tracks whether any reply content was received', async () => {
    const sent = [];
    const buffer = new StreamBuffer(async (chunk) => sent.push(chunk), 0);

    expect(buffer.hasReceivedContent()).toBe(false);
    buffer.append('');
    expect(buffer.hasReceivedContent()).toBe(false);
    buffer.append('hello');
    expect(buffer.hasReceivedContent()).toBe(true);

    await buffer.end();
    expect(sent.join('')).toBe('hello');
  });

  test('preserves per-chunk metadata across asynchronous flushes', async () => {
    const sent = [];
    const buffer = new StreamBuffer(async (chunk, meta) => {
      sent.push({ chunk, meta });
    }, 0);

    buffer.append('before tool', { segment_id: 'msg-1', phase: 'initial' });
    buffer.append('after tool', { segment_id: 'msg-1-seg2', phase: 'post_tool' });
    await buffer.end();

    expect(sent).toEqual([
      { chunk: 'before tool', meta: { segment_id: 'msg-1', phase: 'initial' } },
      { chunk: 'after tool', meta: { segment_id: 'msg-1-seg2', phase: 'post_tool' } },
    ]);
  });
});
