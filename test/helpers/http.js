const { Readable } = require('stream');
const { EventEmitter } = require('events');

class MockResponse extends Readable {
  constructor(opts = {}) {
    super();
    this.statusCode = opts.statusCode || 200;
    this.headers = opts.headers || {};
    this._body = opts.body || Buffer.alloc(0);
  }
  _read() {
    if (this._body) { this.push(this._body); this._body = null; }
    else { this.push(null); }
  }
}

class MockRequest extends EventEmitter {
  end() {}
}

function createHttpMock() {
  let _handler = null;

  const mod = {
    get(urlOrOptions, callback) {
      const res = _handler ? _handler(urlOrOptions) : new MockResponse();
      setImmediate(() => callback(res));
      return new MockRequest();
    },
    setHandler(fn) { _handler = fn; },
    resetHandler() { _handler = null; },
    MockResponse,
  };

  return mod;
}

module.exports = { createHttpMock, MockResponse };
