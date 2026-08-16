const { Readable } = require('stream');
const { createHttpMock, MockResponse } = require('./helpers/http');

const mockHttp = createHttpMock();
const mockHttps = createHttpMock();

jest.mock('http', () => mockHttp);
jest.mock('https', () => mockHttps);
jest.mock('../src/security', () => ({
  resolveAndCheckTarget: jest.fn(),
}));

const { downloadImage } = require('../src/image-downloader');
const { resolveAndCheckTarget } = require('../src/security');

function createImageResponse(body = Buffer.from('fake-image'), contentType = 'image/png') {
  return new MockResponse({
    statusCode: 200,
    headers: { 'content-type': contentType, 'content-length': String(body.length) },
    body,
  });
}

beforeEach(() => {
  mockHttp.resetHandler();
  mockHttps.resetHandler();
  resolveAndCheckTarget.mockResolvedValue({ address: '1.2.3.4', viaTrustedFakeIP: false });
  jest.clearAllMocks();
});

describe('downloadImage', () => {
  test('valid PNG download → returns temp file path', async () => {
    mockHttps.setHandler(() => createImageResponse());

    const tempFiles = new Set();
    const result = await downloadImage('https://example.com/img.png', tempFiles);

    expect(result).toMatch(/chatcc-.*\.png$/);
    expect(tempFiles.has(result)).toBe(true);
  });

  test('invalid URL format → rejects with "Invalid URL"', async () => {
    await expect(downloadImage('not-a-url', new Set())).rejects.toThrow('Invalid URL');
  });

  test('non-HTTP protocol → rejects with "Unsupported protocol"', async () => {
    await expect(downloadImage('ftp://example.com/img.png', new Set())).rejects.toThrow('Unsupported protocol');
  });

  test('plain HTTP image URL is rejected before DNS or network access', async () => {
    await expect(downloadImage('http://example.com/img.png', new Set())).rejects.toThrow('HTTPS required');
    expect(resolveAndCheckTarget).not.toHaveBeenCalled();
  });

  test('HTTPS to HTTP redirect → rejects with downgrade blocked', async () => {
    let callCount = 0;
    mockHttps.setHandler(() => {
      callCount++;
      return new MockResponse({
        statusCode: 302,
        headers: { location: 'http://evil.com/img.png' },
      });
    });

    await expect(downloadImage('https://example.com/img.png', new Set())).rejects.toThrow('HTTPS to HTTP downgrade');
  });

  test('relative HTTPS redirect → resolves against current URL', async () => {
    let callCount = 0;
    mockHttps.setHandler((options) => {
      callCount++;
      if (callCount === 1) {
        expect(options.hostname).toBe('1.2.3.4');
        expect(options.headers.Host).toBe('example.com');
        expect(options.servername).toBe('example.com');
        return new MockResponse({
          statusCode: 302,
          headers: { location: '/final.png' },
        });
      }
      expect(options).toMatchObject({
        protocol: 'https:',
        hostname: '1.2.3.4',
        path: '/final.png',
        servername: 'example.com',
      });
      expect(options.headers.Host).toBe('example.com');
      return createImageResponse();
    });

    const result = await downloadImage('https://example.com/start.png', new Set());
    expect(result).toMatch(/\.png$/);
  });

  test('too many redirects (5+) → rejects', async () => {
    let redirects = 0;
    mockHttps.setHandler(() => {
      redirects++;
      return new MockResponse({
        statusCode: 302,
        headers: { location: 'https://example.com/r' + redirects },
      });
    });

    await expect(downloadImage('https://example.com/img.png', new Set())).rejects.toThrow('Too many redirects');
  });

  test('redirect to invalid URL → rejects', async () => {
    mockHttps.setHandler(() => new MockResponse({
      statusCode: 302,
      headers: { location: 'http://[::1' },
    }));

    await expect(downloadImage('https://example.com/img.png', new Set())).rejects.toThrow('Invalid redirect URL');
  });

  test('DNS resolves to private IP → rejects', async () => {
    resolveAndCheckTarget.mockRejectedValue(new Error('Private IP not allowed'));

    await expect(downloadImage('https://example.com/img.png', new Set())).rejects.toThrow('Private IP not allowed');
  });

  test('connects to the DNS-checked IP instead of re-resolving hostname', async () => {
    resolveAndCheckTarget.mockResolvedValue({ address: '93.184.216.34', viaTrustedFakeIP: false });
    mockHttps.setHandler((options) => {
      expect(options.hostname).toBe('93.184.216.34');
      expect(options.headers.Host).toBe('example.com');
      expect(options.servername).toBe('example.com');
      expect(options.path).toBe('/img.png?sig=1');
      return createImageResponse();
    });

    const tempFiles = new Set();
    const result = await downloadImage('https://example.com/img.png?sig=1', tempFiles);
    expect(result).toMatch(/\.png$/);
    expect(resolveAndCheckTarget).toHaveBeenCalledWith('example.com', {
      protocol: 'https:',
      allowTrustedFakeIP: true,
    });
  });

  test('trusted Tencent fake-IP resolution uses the verified hostname for the TUN connection', async () => {
    resolveAndCheckTarget.mockResolvedValue({ address: '38.65.217.224', viaTrustedFakeIP: true });
    mockHttps.setHandler((options) => {
      expect(options).toMatchObject({
        hostname: '1600142242-cn.rich.my-imcloud.com',
        servername: '1600142242-cn.rich.my-imcloud.com',
        rejectUnauthorized: true,
      });
      expect(options.headers.Host).toBe('1600142242-cn.rich.my-imcloud.com');
      return createImageResponse();
    });

    const result = await downloadImage(
      'https://1600142242-cn.rich.my-imcloud.com/test.png',
      new Set()
    );
    expect(result).toMatch(/\.png$/);
  });

  test('HTTP 404 → rejects with status code', async () => {
    mockHttps.setHandler(() => new MockResponse({ statusCode: 404 }));

    await expect(downloadImage('https://example.com/img.png', new Set())).rejects.toThrow('HTTP 404');
  });

  test('non-image content type → rejects', async () => {
    mockHttps.setHandler(() => createImageResponse(Buffer.from('text'), 'text/html'));

    await expect(downloadImage('https://example.com/img.png', new Set())).rejects.toThrow('Invalid content type');
  });

  test('unsupported image type → rejects before Claude input', async () => {
    mockHttps.setHandler(() => createImageResponse(Buffer.from('<svg/>'), 'image/svg+xml'));

    await expect(downloadImage('https://example.com/img.svg', new Set())).rejects.toThrow('Invalid content type');
  });

  test('file too large (content-length) → rejects', async () => {
    mockHttps.setHandler(() => new MockResponse({
      statusCode: 200,
      headers: { 'content-type': 'image/png', 'content-length': '99999999999' },
    }));

    await expect(downloadImage('https://example.com/img.png', new Set())).rejects.toThrow('File too large');
  });

  test('download failure → temp file cleaned from set', async () => {
    mockHttps.setHandler(() => new MockResponse({ statusCode: 500 }));

    const tempFiles = new Set();
    await expect(downloadImage('https://example.com/img.png', tempFiles)).rejects.toThrow('HTTP 500');
    expect(tempFiles.size).toBe(0);
  });

  test('successful download with .jpg extension from URL', async () => {
    mockHttps.setHandler(() => createImageResponse(Buffer.from('jpg-data'), 'image/jpeg'));

    const tempFiles = new Set();
    const result = await downloadImage('https://example.com/photo.jpg', tempFiles);

    expect(result).toMatch(/\.jpg$/);
    expect(tempFiles.has(result)).toBe(true);
  });

  // COS / IM image URLs are often bare UUIDs with no extension. The URL-derived ext
  // defaults to 'png', but the real Content-Type must win so the downstream media_type
  // matches the bytes.
  test('extensionless URL + image/jpeg → realigns to .jpg, not default .png', async () => {
    mockHttps.setHandler(() => createImageResponse(Buffer.from('jpg-data'), 'image/jpeg'));

    const tempFiles = new Set();
    const result = await downloadImage('https://cos.example.com/a1b2c3d4-e5f6', tempFiles);

    expect(result).toMatch(/chatcc-.*\.jpg$/);
    expect(tempFiles.has(result)).toBe(true);
    expect(tempFiles.size).toBe(1); // the stale .png placeholder must be dropped
  });

  test('extensionless URL + image/png → keeps .png', async () => {
    mockHttps.setHandler(() => createImageResponse(Buffer.from('png-data'), 'image/png'));

    const tempFiles = new Set();
    const result = await downloadImage('https://cos.example.com/abcdef', tempFiles);

    expect(result).toMatch(/chatcc-.*\.png$/);
    expect(tempFiles.has(result)).toBe(true);
    expect(tempFiles.size).toBe(1);
  });

  // Bug #10: res.destroy() on size overflow, res.resume() on non-200
  test('size overflow during download → destroys response stream', async () => {
    const hugeData = Buffer.alloc(15 * 1024 * 1024, 'x'); // 15MB
    let destroyed = false;
    const res = new MockResponse({
      statusCode: 200,
      headers: { 'content-type': 'image/png' }, // no content-length
      body: hugeData,
    });
    const origDestroy = res.destroy.bind(res);
    res.destroy = jest.fn((...args) => { destroyed = true; return origDestroy(...args); });

    mockHttps.setHandler(() => res);

    const tempFiles = new Set();
    await expect(downloadImage('https://example.com/big.png', tempFiles)).rejects.toThrow('File too large');
    expect(destroyed).toBe(true);
    expect(tempFiles.size).toBe(0);
  });

  test('non-200 response → drains body with resume()', async () => {
    let resumed = false;
    const res = new MockResponse({ statusCode: 403 });
    const origResume = res.resume.bind(res);
    res.resume = jest.fn(() => { resumed = true; return origResume(); });

    mockHttps.setHandler(() => res);

    await expect(downloadImage('https://example.com/forbidden.png', new Set())).rejects.toThrow('HTTP 403');
    expect(resumed).toBe(true);
  });
});
