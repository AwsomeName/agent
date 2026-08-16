const path = require('path');
const {
  parseAcpArgs,
  resolveKimiCommand,
  permissionResponseForPolicy,
  probeKimi,
  runAcpCommand,
} = require('../src/acp-cli');

describe('ACP CLI', () => {
  test('parses the bounded Kimi text probe command', () => {
    expect(parseAcpArgs([
      'probe', 'kimi', '--json', '--cwd', '.', '--prompt', 'OK',
      '--permission', 'allow-once',
    ]))
      .toMatchObject({
        command: 'probe',
        runtime: 'kimi',
        json: true,
        cwd: path.resolve('.'),
        prompt: 'OK',
        permission: 'allow-once',
      });
    expect(() => parseAcpArgs(['probe', 'opencode'])).toThrow('Only');
    expect(() => parseAcpArgs(['probe', 'kimi', '--command', 'other'])).toThrow('Unknown ACP option');
    expect(() => parseAcpArgs(['probe', 'kimi', '--permission', 'allow-always']))
      .toThrow('--permission must be');
  });

  test('selects only the exact one-time permission option', () => {
    const request = {
      options: [
        { optionId: 'always', kind: 'allow_always' },
        { optionId: 'once', kind: 'allow_once' },
        { optionId: 'reject', kind: 'reject_once' },
      ],
    };
    expect(permissionResponseForPolicy(request, 'allow-once')).toMatchObject({
      response: { outcome: { outcome: 'selected', optionId: 'once' } },
      decision: { selectedKind: 'allow_once' },
    });
    expect(permissionResponseForPolicy(request, 'reject-once')).toMatchObject({
      response: { outcome: { outcome: 'selected', optionId: 'reject' } },
      decision: { selectedKind: 'reject_once' },
    });
    expect(permissionResponseForPolicy(request, 'cancel')).toMatchObject({
      response: { outcome: { outcome: 'cancelled' } },
    });
    expect(() => permissionResponseForPolicy({
      options: [{ optionId: 'always', kind: 'allow_always' }],
    }, 'allow-once')).toThrow(expect.objectContaining({
      code: 'ACP_PERMISSION_OPTION_UNAVAILABLE',
    }));
  });

  test('prefers an explicit Kimi binary and checks its standard user install path', () => {
    const resolver = jest.fn((command) => (
      command === '/custom/kimi' || command === '/home/test/.kimi-code/bin/kimi'
        ? command
        : ''
    ));
    expect(resolveKimiCommand({ CHATCC_KIMI_BIN: '/custom/kimi' }, {
      resolveExecutable: resolver,
      home: '/home/test',
    })).toBe('/custom/kimi');
    expect(resolveKimiCommand({ PATH: '/usr/bin' }, {
      resolveExecutable: resolver,
      home: '/home/test',
    })).toBe('/home/test/.kimi-code/bin/kimi');
  });

  test('runs one text-only ACP probe and denies unexpected permissions', async () => {
    let controllerOptions;
    const close = jest.fn(async () => {});
    const result = await probeKimi({
      cwd: '/tmp/work',
      prompt: 'reply OK',
      permission: 'reject-once',
    }, {
      resolveKimiCommand: () => '/test/kimi',
      safeVersion: () => '0.31.1',
      connectionFactory: (descriptor, options) => {
        expect(descriptor).toEqual(expect.objectContaining({
          id: 'kimi_code',
          command: '/test/kimi',
          args: ['acp'],
        }));
        controllerOptions = options;
        return {
          async start() {
            return {
              initialize: { protocolVersion: 1 },
              sessionId: 'kimi-session-1',
            };
          },
          async prompt() {
            await controllerOptions.onSessionUpdate({
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'OK' },
              },
            });
            const permission = await controllerOptions.onPermissionRequest({
              toolCall: {},
              options: [
                { optionId: 'allow-once-id', kind: 'allow_once' },
                { optionId: 'reject-once-id', kind: 'reject_once' },
              ],
            });
            expect(permission).toEqual({
              outcome: { outcome: 'selected', optionId: 'reject-once-id' },
            });
            return { stopReason: 'end_turn' };
          },
          close,
        };
      },
    });

    expect(result).toMatchObject({
      ok: true,
      runtime: 'kimi_code',
      runtimeVersion: '0.31.1',
      protocolVersion: 1,
      runtimeSessionId: 'kimi-session-1',
      stopReason: 'end_turn',
      text: 'OK',
      permissionCount: 1,
      permissionPolicy: 'reject-once',
      permissionDecisions: [{
        availableKinds: ['allow_once', 'reject_once'],
        selectedKind: 'reject_once',
      }],
    });
    expect(close).toHaveBeenCalledTimes(1);
  });

  test('prints a machine-readable failure without leaking into the success path', async () => {
    let stdout = '';
    const code = await runAcpCommand(['probe', 'kimi', '--json'], {
      stdout: { write: text => { stdout += text; } },
      stderr: { write: () => {} },
      resolveKimiCommand: () => '',
    });
    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: false,
      runtime: 'kimi_code',
      code: 'ACP_BINARY_NOT_FOUND',
    });
  });
});
