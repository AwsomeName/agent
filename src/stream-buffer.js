const MAX_BUFFER_SIZE = 2 * 1024 * 1024; // 2MB
const MAX_CHUNK_BYTES = 7000; // Leave room for JSON metadata under Tencent IM's 12KB limit.

function splitByUTF8Bytes(text, maxBytes = MAX_CHUNK_BYTES) {
  const chunks = [];
  let current = '';
  let currentBytes = 0;
  for (const character of text) {
    const bytes = Buffer.byteLength(character, 'utf8');
    if (current && currentBytes + bytes > maxBytes) {
      chunks.push(current);
      current = '';
      currentBytes = 0;
    }
    current += character;
    currentBytes += bytes;
  }
  if (current) chunks.push(current);
  return chunks;
}

class StreamBuffer {
  constructor(sendFn, intervalMs = 200) {
    this.buffer = '';
    this.parts = [];
    this.sendFn = sendFn;
    this._scheduled = false;
    this.intervalMs = intervalMs;
    this._ended = false;
    this._overflowed = false;
    this._flushPromise = null;
    this._receivedChars = 0;
  }

  append(text) {
    if (this._ended) return;
    const chunk = String(text || '');
    if (!chunk) return;
    this._receivedChars += chunk.length;
    this.buffer += chunk;
    this.parts.push({ text: chunk, meta: arguments.length > 1 ? arguments[1] : null });
    if (this.buffer.length > MAX_BUFFER_SIZE) {
      if (!this._overflowed) {
        this._overflowed = true;
        console.error(`[StreamBuffer] Buffer exceeded ${MAX_BUFFER_SIZE} bytes, discarding overflow`);
      }
      this.buffer = this.buffer.slice(-Math.floor(MAX_BUFFER_SIZE / 2));
      this.parts = [{ text: this.buffer, meta: this.parts[this.parts.length - 1]?.meta || null }];
    }
    if (!this._scheduled) {
      this._scheduled = true;
      const timer = setTimeout(() => this._flush(), this.intervalMs);
      timer.unref?.();
    }
  }

  async _flush() {
    this._scheduled = false;
    if (this._flushPromise) return this._flushPromise;
    this._flushPromise = (async () => {
      while (this.parts.length > 0) {
        const parts = this.parts;
        this.parts = [];
        this.buffer = '';
        for (let partIndex = 0; partIndex < parts.length; partIndex++) {
          const part = parts[partIndex];
          const chunks = splitByUTF8Bytes(part.text);
          for (let index = 0; index < chunks.length; index++) {
            const chunk = chunks[index];
            try {
              await this.sendFn(chunk, part.meta || null);
            } catch (e) {
              const unsentText = chunks.slice(index).join('') + parts.slice(partIndex + 1).map(p => p.text).join('');
              const unsentParts = [
                { text: chunks.slice(index).join(''), meta: part.meta || null },
                ...parts.slice(partIndex + 1),
              ].filter(p => p.text);
              if (this.buffer.length + unsentText.length > MAX_BUFFER_SIZE) {
                console.error('[StreamBuffer] Send failed and buffer full, discarding:', e.message, e.stack);
              } else {
                this.parts = unsentParts.concat(this.parts);
                this.buffer = unsentText + this.buffer;
                console.error('[StreamBuffer] Send failed, will retry:', e.message, e.stack);
              }
              return;
            }
          }
        }
      }
    })();
    try {
      await this._flushPromise;
    } finally {
      this._flushPromise = null;
    }
  }

  flush() {
    return this._flush();
  }

  hasReceivedContent() {
    return this._receivedChars > 0;
  }

  end() {
    this._ended = true;
    return this._flush();
  }
}

module.exports = { StreamBuffer, splitByUTF8Bytes, MAX_CHUNK_BYTES };
