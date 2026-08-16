const fs = require('fs');
const path = require('path');
const os = require('os');
const dns = require('dns');
const net = require('net');
const { EventEmitter } = require('events');
const realTencentDoHFixture = require('./fixtures/tencent-im-cloudflare-doh.json');
const {
  isWorkspaceAllowed,
  isPrivateIP,
  resolveAndCheckIP,
  resolveHomePath,
  buildPermissions,
  parseTerminalCommand,
  summarizeTerminalCommand,
  parsePublicDNSPayload,
  queryPublicDNS,
  resolveTrustedPublicHost,
  resolveAndCheckTarget,
} = require('../src/security');
const { PERMISSION_MODES, PERMISSION_ACTIONS } = require('../src/constants');

describe('isWorkspaceAllowed', () => {
  test('allows home directory', () => {
    expect(isWorkspaceAllowed(os.homedir())).toBe(true);
  });

  test('allows subdirectory of home that exists', () => {
    const desktop = path.join(os.homedir(), 'Desktop');
    if (fs.existsSync(desktop)) {
      expect(isWorkspaceAllowed(desktop)).toBe(true);
    }
  });

  test('blocks /etc', () => {
    expect(isWorkspaceAllowed('/etc')).toBe(false);
  });

  test('blocks /var', () => {
    expect(isWorkspaceAllowed('/var')).toBe(false);
  });

  test('blocks /tmp', () => {
    expect(isWorkspaceAllowed('/tmp')).toBe(false);
  });

  test('blocks /root', () => {
    expect(isWorkspaceAllowed('/root')).toBe(false);
  });

  test('blocks /sys', () => {
    expect(isWorkspaceAllowed('/sys')).toBe(false);
  });

  test('blocks non-existent paths', () => {
    expect(isWorkspaceAllowed('/nonexistent/path/that/does/not/exist')).toBe(false);
  });

  test('blocks paths outside home directory', () => {
    expect(isWorkspaceAllowed('/usr/local')).toBe(false);
  });
});

describe('isPrivateIP', () => {
  test('detects loopback IPv4', () => {
    expect(isPrivateIP('127.0.0.1')).toBe(true);
    expect(isPrivateIP('127.0.0.2')).toBe(true);
    expect(isPrivateIP('127.255.255.255')).toBe(true);
  });

  test('detects loopback IPv6', () => {
    expect(isPrivateIP('::1')).toBe(true);
    expect(isPrivateIP('[::1]')).toBe(true);
    expect(isPrivateIP('::')).toBe(true);
  });

  test('detects 10.x.x.x', () => {
    expect(isPrivateIP('10.0.0.1')).toBe(true);
  });

  test('detects 172.16-31.x.x', () => {
    expect(isPrivateIP('172.16.0.1')).toBe(true);
    expect(isPrivateIP('172.31.255.255')).toBe(true);
    expect(isPrivateIP('172.32.0.1')).toBe(false);
  });

  test('detects 192.168.x.x', () => {
    expect(isPrivateIP('192.168.1.1')).toBe(true);
  });

  test('detects link-local', () => {
    expect(isPrivateIP('169.254.1.1')).toBe(true);
  });

  test('detects CGNAT and reserved IPv4 ranges', () => {
    expect(isPrivateIP('0.0.0.0')).toBe(true);
    expect(isPrivateIP('100.64.0.1')).toBe(true);
    expect(isPrivateIP('100.127.255.255')).toBe(true);
    expect(isPrivateIP('100.128.0.1')).toBe(false);
    expect(isPrivateIP('192.0.0.1')).toBe(true);
    expect(isPrivateIP('198.18.0.1')).toBe(true);
    expect(isPrivateIP('224.0.0.1')).toBe(true);
  });

  test('detects IPv4-mapped IPv6', () => {
    expect(isPrivateIP('::ffff:192.168.1.1')).toBe(true);
    expect(isPrivateIP('::ffff:127.0.0.2')).toBe(true);
  });

  test('detects fc00::/7 (unique local)', () => {
    expect(isPrivateIP('fc00::1')).toBe(true);
    expect(isPrivateIP('fd12:3456::1')).toBe(true);
  });

  test('detects fe80:: (link-local)', () => {
    expect(isPrivateIP('fe80::1')).toBe(true);
    expect(isPrivateIP('fe80::1%lo0')).toBe(true);
  });

  test('allows public IP', () => {
    expect(isPrivateIP('8.8.8.8')).toBe(false);
    expect(isPrivateIP('1.1.1.1')).toBe(false);
    expect(isPrivateIP('[2001:4860:4860::8888]')).toBe(false);
  });
});

describe('resolveAndCheckIP', () => {
  let lookupSpy;

  afterEach(() => {
    if (lookupSpy) lookupSpy.mockRestore();
    lookupSpy = null;
  });

  test('returns the checked public address', async () => {
    lookupSpy = jest.spyOn(dns, 'lookup').mockImplementation((host, options, cb) => {
      cb(null, [{ address: '93.184.216.34', family: 4 }]);
    });

    await expect(resolveAndCheckIP('example.com')).resolves.toBe('93.184.216.34');
    expect(lookupSpy).toHaveBeenCalledWith('example.com', { all: true, verbatim: false }, expect.any(Function));
  });

  test('rejects when any DNS answer is private', async () => {
    lookupSpy = jest.spyOn(dns, 'lookup').mockImplementation((host, options, cb) => {
      cb(null, [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.2', family: 4 },
      ]);
    });

    await expect(resolveAndCheckIP('rebind.example')).rejects.toThrow('Private IP not allowed');
  });

  test('normalizes bracketed IPv6 literals before lookup', async () => {
    lookupSpy = jest.spyOn(dns, 'lookup').mockImplementation((host, options, cb) => {
      cb(null, [{ address: '2001:4860:4860::8888', family: 6 }]);
    });

    await expect(resolveAndCheckIP('[2001:4860:4860::8888]')).resolves.toBe('2001:4860:4860::8888');
    expect(lookupSpy).toHaveBeenCalledWith('2001:4860:4860::8888', { all: true, verbatim: false }, expect.any(Function));
  });

  test('trusted Tencent IM image host can replace Clash fake-IP with validated public DNS chain', async () => {
    const hostname = '1600142242-cn.rich.my-imcloud.com';
    lookupSpy = jest.spyOn(dns, 'lookup').mockImplementation((host, options, cb) => {
      cb(null, [{ address: '198.18.0.41', family: 4 }]);
    });
    const resolvePublicHost = jest.fn(async () => ({
      addresses: ['43.153.248.97', '43.153.248.67'],
      cnameChain: [
        hostname,
        'cn.imrich.qcloud.com',
        'imrich.tencent-cloud-gslb.com',
      ],
    }));

    await expect(resolveAndCheckIP(hostname, {
      protocol: 'https:',
      allowTrustedFakeIP: true,
      resolvePublicHost,
    })).resolves.toBe('43.153.248.97');
    expect(resolvePublicHost).toHaveBeenCalledWith(hostname);
  });

  test('trusted Tencent IM image host accepts the observed Clash dual-stack fake-IP pair', async () => {
    const hostname = '1600142242-cn.rich.my-imcloud.com';
    lookupSpy = jest.spyOn(dns, 'lookup').mockImplementation((host, options, cb) => {
      cb(null, [
        { address: '198.18.0.51', family: 4 },
        { address: 'fdfe:dcba:9876::24', family: 6 },
      ]);
    });
    const resolvePublicHost = jest.fn(async () => ({
      addresses: ['38.65.217.224'],
      cnameChain: [
        hostname,
        'cn.imrich.qcloud.com',
        'accelerator.tencent-cloud.com',
        'accelerator-v1.tencent-cloud-gslb.com',
      ],
    }));

    await expect(resolveAndCheckTarget(hostname, {
      protocol: 'https:',
      allowTrustedFakeIP: true,
      resolvePublicHost,
    })).resolves.toEqual({ address: '38.65.217.224', viaTrustedFakeIP: true });
    expect(resolvePublicHost).toHaveBeenCalledWith(hostname);
  });

  test('hostname connection permission is issued only for a validated Tencent fake-IP resolution', async () => {
    const hostname = '1600142242-cn.rich.my-imcloud.com';
    lookupSpy = jest.spyOn(dns, 'lookup').mockImplementation((host, options, cb) => {
      cb(null, [{ address: '198.18.0.41', family: 4 }]);
    });
    const resolvePublicHost = jest.fn(async () => ({
      addresses: ['38.65.217.224'],
      cnameChain: [
        hostname,
        'cn.imrich.qcloud.com',
        'accelerator.tencent-cloud.com',
        'accelerator-v1.tencent-cloud-gslb.com',
      ],
    }));

    await expect(resolveAndCheckTarget(hostname, {
      protocol: 'https:',
      allowTrustedFakeIP: true,
      resolvePublicHost,
    })).resolves.toEqual({ address: '38.65.217.224', viaTrustedFakeIP: true });

    await expect(resolveAndCheckTarget('attacker.example', {
      protocol: 'https:',
      allowTrustedFakeIP: true,
      resolvePublicHost,
    })).rejects.toThrow('Private IP not allowed');

    lookupSpy.mockImplementation((host, options, cb) => {
      cb(null, [{ address: '93.184.216.34', family: 4 }]);
    });
    await expect(resolveAndCheckTarget('example.com', {
      protocol: 'https:',
      allowTrustedFakeIP: true,
    })).resolves.toEqual({ address: '93.184.216.34', viaTrustedFakeIP: false });
  });

  test('production trusted DNS uses a CA-verified hostname transport compatible with TUN proxies', async () => {
    const hostname = '1600142242-cn.rich.my-imcloud.com';
    const requestTransport = jest.fn((options, callback) => {
      expect(options).toMatchObject({
        protocol: 'https:',
        hostname: 'cloudflare-dns.com',
        port: 443,
        servername: 'cloudflare-dns.com',
        rejectUnauthorized: true,
      });
      expect(net.isIP(options.hostname)).toBe(0);
      expect(options.headers).toEqual({ Accept: 'application/dns-json' });

      const response = new EventEmitter();
      response.statusCode = 200;
      response.setEncoding = jest.fn();
      response.resume = jest.fn();
      const request = new EventEmitter();
      request.setTimeout = jest.fn();
      request.destroy = jest.fn(error => request.emit('error', error));
      queueMicrotask(() => {
        callback(response);
        response.emit('data', JSON.stringify(realTencentDoHFixture));
        response.emit('end');
      });
      return request;
    });

    await expect(queryPublicDNS(hostname, undefined, requestTransport)).resolves.toEqual({
      addresses: ['38.65.217.224'],
      cnameChain: [
        hostname,
        'cn.imrich.qcloud.com',
        'accelerator.tencent-cloud.com',
        'accelerator-v1.tencent-cloud-gslb.com',
      ],
    });
    expect(requestTransport).toHaveBeenCalledTimes(1);
  });

  test('trusted DNS transport retries within a fixed bound and never falls back', async () => {
    const hostname = '1600142242-cn.rich.my-imcloud.com';
    const query = jest.fn(async () => {
      throw new Error('simulated trusted DNS outage');
    });

    await expect(resolveTrustedPublicHost(hostname, query, 0)).rejects.toThrow('simulated trusted DNS outage');
    expect(query).toHaveBeenCalledTimes(6);
    expect(query.mock.calls.map(([, provider]) => provider.hostname)).toEqual([
      'cloudflare-dns.com',
      'dns.google',
      'cloudflare-dns.com',
      'dns.google',
      'cloudflare-dns.com',
      'dns.google',
    ]);
  });

  test('accepts the captured Tencent accelerator CNAME family without trusting arbitrary Tencent domains', async () => {
    const hostname = '1600142242-cn.rich.my-imcloud.com';
    lookupSpy = jest.spyOn(dns, 'lookup').mockImplementation((host, options, cb) => {
      cb(null, [{ address: '198.18.0.41', family: 4 }]);
    });
    const resolution = parsePublicDNSPayload(hostname, realTencentDoHFixture);

    await expect(resolveAndCheckIP(hostname, {
      protocol: 'https:',
      allowTrustedFakeIP: true,
      resolvePublicHost: async () => resolution,
    })).resolves.toBe('38.65.217.224');

    for (const untrustedName of [
      'storage.qcloud.com',
      'api.tencent-cloud.com',
      'attacker.tencent-cloud-gslb.com',
    ]) {
      await expect(resolveAndCheckIP(hostname, {
        protocol: 'https:',
        allowTrustedFakeIP: true,
        resolvePublicHost: async () => ({
          addresses: ['93.184.216.34'],
          cnameChain: [hostname, 'cn.imrich.qcloud.com', untrustedName],
        }),
      })).rejects.toThrow(/Untrusted Tencent IM DNS chain/);
    }
  });

  test('attacker domain with Clash fake-IP cannot use Tencent compatibility resolver', async () => {
    lookupSpy = jest.spyOn(dns, 'lookup').mockImplementation((host, options, cb) => {
      cb(null, [{ address: '198.18.0.99', family: 4 }]);
    });
    const resolvePublicHost = jest.fn(async () => ({
      addresses: ['93.184.216.34'],
      cnameChain: ['attacker.example'],
    }));

    await expect(resolveAndCheckIP('attacker.example', {
      protocol: 'https:',
      allowTrustedFakeIP: true,
      resolvePublicHost,
    })).rejects.toThrow('Private IP not allowed');
    expect(resolvePublicHost).not.toHaveBeenCalled();
  });

  test('trusted fallback is denied for HTTP and mixed public/private system DNS', async () => {
    const hostname = '1600142242-cn.rich.my-imcloud.com';
    const resolvePublicHost = jest.fn(async () => ({
      addresses: ['43.153.248.97'],
      cnameChain: [hostname, 'cn.imrich.qcloud.com'],
    }));
    lookupSpy = jest.spyOn(dns, 'lookup').mockImplementation((host, options, cb) => {
      cb(null, [{ address: '198.18.0.41', family: 4 }]);
    });
    await expect(resolveAndCheckIP(hostname, {
      protocol: 'http:',
      allowTrustedFakeIP: true,
      resolvePublicHost,
    })).rejects.toThrow('Private IP not allowed');

    lookupSpy.mockImplementation((host, options, cb) => {
      cb(null, [
        { address: '198.18.0.41', family: 4 },
        { address: '43.153.248.97', family: 4 },
      ]);
    });
    await expect(resolveAndCheckIP(hostname, {
      protocol: 'https:',
      allowTrustedFakeIP: true,
      resolvePublicHost,
    })).rejects.toThrow('Private IP not allowed');

    lookupSpy.mockImplementation((host, options, cb) => {
      cb(null, [
        { address: '198.18.0.41', family: 4 },
        { address: 'fd00::41', family: 6 },
      ]);
    });
    await expect(resolveAndCheckIP(hostname, {
      protocol: 'https:',
      allowTrustedFakeIP: true,
      resolvePublicHost,
    })).rejects.toThrow('Private IP not allowed');
    expect(resolvePublicHost).not.toHaveBeenCalled();
  });

  test('trusted fallback fails closed for unavailable DNS, private answers, or an untrusted CNAME', async () => {
    const hostname = '1600142242-cn.rich.my-imcloud.com';
    lookupSpy = jest.spyOn(dns, 'lookup').mockImplementation((host, options, cb) => {
      cb(null, [{ address: '198.18.0.41', family: 4 }]);
    });

    await expect(resolveAndCheckIP(hostname, {
      protocol: 'https:',
      allowTrustedFakeIP: true,
      resolvePublicHost: async () => { throw new Error('DoH unavailable'); },
    })).rejects.toThrow('DoH unavailable');

    await expect(resolveAndCheckIP(hostname, {
      protocol: 'https:',
      allowTrustedFakeIP: true,
      resolvePublicHost: async () => ({
        addresses: ['127.0.0.1'],
        cnameChain: [hostname, 'cn.imrich.qcloud.com'],
      }),
    })).rejects.toThrow('Private IP not allowed');

    await expect(resolveAndCheckIP(hostname, {
      protocol: 'https:',
      allowTrustedFakeIP: true,
      resolvePublicHost: async () => ({
        addresses: ['43.153.248.97'],
        cnameChain: [hostname, 'attacker.example'],
      }),
    })).rejects.toThrow('Untrusted Tencent IM DNS chain');
  });
});

describe('resolveHomePath', () => {
  test('resolves ~ to home directory', () => {
    expect(resolveHomePath('~')).toBe(os.homedir());
  });

  test('resolves ~/ to home directory', () => {
    expect(resolveHomePath('~/')).toBe(os.homedir());
  });

  test('resolves ~/subdirectory', () => {
    expect(resolveHomePath('~/Documents')).toBe(path.join(os.homedir(), 'Documents'));
  });

  test('resolves absolute path', () => {
    expect(resolveHomePath('/usr/local')).toBe('/usr/local');
  });

  test('resolves relative path', () => {
    const expected = path.resolve('foo/bar');
    expect(resolveHomePath('foo/bar')).toBe(expected);
  });

  test('blocks path traversal via ~/../', () => {
    expect(resolveHomePath('~/../etc')).toBeNull();
  });

  test('blocks path traversal via ~/../../', () => {
    expect(resolveHomePath('~/../../etc')).toBeNull();
  });
});

describe('buildPermissions', () => {
  test('defaults falsy input to auto_all', () => {
    expect(buildPermissions(null)).toEqual({
      defaultMode: PERMISSION_MODES.AUTO_ALL,
      fileRead: PERMISSION_ACTIONS.AUTO_ALLOW,
      fileEdit: PERMISSION_ACTIONS.AUTO_ALLOW,
      codeExec: PERMISSION_ACTIONS.AUTO_ALLOW,
    });
    expect(buildPermissions(undefined)).toEqual({
      defaultMode: PERMISSION_MODES.AUTO_ALL,
      fileRead: PERMISSION_ACTIONS.AUTO_ALLOW,
      fileEdit: PERMISSION_ACTIONS.AUTO_ALLOW,
      codeExec: PERMISSION_ACTIONS.AUTO_ALLOW,
    });
  });

  test('applies auto_all defaults', () => {
    const perms = buildPermissions({});
    expect(perms).toEqual({
      defaultMode: PERMISSION_MODES.AUTO_ALL,
      fileRead: PERMISSION_ACTIONS.AUTO_ALLOW,
      fileEdit: PERMISSION_ACTIONS.AUTO_ALLOW,
      codeExec: PERMISSION_ACTIONS.AUTO_ALLOW,
    });
  });

  test('keeps category defaults strict for explicit confirm mode', () => {
    const perms = buildPermissions({ default_mode: PERMISSION_MODES.CONFIRM_EVERY });
    expect(perms).toEqual({
      defaultMode: PERMISSION_MODES.CONFIRM_EVERY,
      fileRead: PERMISSION_ACTIONS.CONFIRM,
      fileEdit: PERMISSION_ACTIONS.CONFIRM,
      codeExec: PERMISSION_ACTIONS.CONFIRM,
    });
  });

  test('uses provided values', () => {
    const perms = buildPermissions({
      default_mode: PERMISSION_MODES.AUTO_ALL,
      file_read: PERMISSION_ACTIONS.AUTO_ALLOW,
      file_edit: PERMISSION_ACTIONS.AUTO_ALLOW,
      code_exec: PERMISSION_ACTIONS.AUTO_ALLOW,
    });
    expect(perms).toEqual({
      defaultMode: PERMISSION_MODES.AUTO_ALL,
      fileRead: PERMISSION_ACTIONS.AUTO_ALLOW,
      fileEdit: PERMISSION_ACTIONS.AUTO_ALLOW,
      codeExec: PERMISSION_ACTIONS.AUTO_ALLOW,
    });
  });

  test('normalizes legacy Chinese strings to new identifiers', () => {
    const perms = buildPermissions({
      default_mode: '每次确认',
      file_read: '自动允许',
      file_edit: '需要确认',
      code_exec: '需要确认',
    });
    expect(perms).toEqual({
      defaultMode: PERMISSION_MODES.CONFIRM_EVERY,
      fileRead: PERMISSION_ACTIONS.AUTO_ALLOW,
      fileEdit: PERMISSION_ACTIONS.CONFIRM,
      codeExec: PERMISSION_ACTIONS.CONFIRM,
    });
  });

  test('normalizes legacy Chinese strings for auto_all mode', () => {
    const perms = buildPermissions({
      default_mode: '自动全部允许',
      file_read: '自动允许',
      file_edit: '自动允许',
      code_exec: '自动允许',
    });
    expect(perms).toEqual({
      defaultMode: PERMISSION_MODES.AUTO_ALL,
      fileRead: PERMISSION_ACTIONS.AUTO_ALLOW,
      fileEdit: PERMISSION_ACTIONS.AUTO_ALLOW,
      codeExec: PERMISSION_ACTIONS.AUTO_ALLOW,
    });
  });
});

describe('terminal command security', () => {
  const cwd = process.cwd();

  test('allows conservative read-only commands', () => {
    expect(parseTerminalCommand('pwd', { cwd })).toEqual({ ok: true, command: 'pwd', args: [] });
    expect(parseTerminalCommand('ls -la .', { cwd })).toEqual({ ok: true, command: 'ls', args: ['-la', '.'] });
    expect(parseTerminalCommand('git status', { cwd })).toEqual({ ok: true, command: 'git', args: ['status'] });
  });

  test('rejects commands that can leak secrets or execute indirectly', () => {
    expect(parseTerminalCommand('cat ~/.ssh/id_rsa', { cwd }).ok).toBe(false);
    expect(parseTerminalCommand('env', { cwd }).ok).toBe(false);
    expect(parseTerminalCommand('curl http://169.254.169.254/latest/meta-data/', { cwd }).ok).toBe(false);
    expect(parseTerminalCommand('awk BEGIN{system("id")}', { cwd }).ok).toBe(false);
    expect(parseTerminalCommand('sed -i s/foo/bar/g package.json', { cwd }).ok).toBe(false);
  });

  test('rejects paths outside the workspace', () => {
    const parsed = parseTerminalCommand('ls /etc', { cwd });
    expect(parsed.ok).toBe(false);
    expect(parsed.reason).toContain('工作区');
  });

  test('rejects git flags that can load config or external commands', () => {
    expect(parseTerminalCommand('git -c core.pager=sh status', { cwd }).ok).toBe(false);
    expect(parseTerminalCommand('git -C /etc status', { cwd }).ok).toBe(false);
    expect(parseTerminalCommand('git diff --ext-diff', { cwd }).ok).toBe(false);
    expect(parseTerminalCommand('git show --textconv HEAD', { cwd }).ok).toBe(false);
    expect(parseTerminalCommand('git diff --output=/tmp/leak', { cwd }).ok).toBe(false);
  });

  test('summarizes terminal commands without preserving raw arguments', () => {
    expect(summarizeTerminalCommand('ls -la .')).toBe('ls argc=2');
    expect(summarizeTerminalCommand('cat ~/.ssh/id_rsa')).toBe('cat [rejected]');
  });
});
