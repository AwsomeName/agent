const {
  parseEnvNullOutput,
  parseDotEnvContent,
  buildDaemonEnv,
} = require('../src/host-env');
const fs = require('fs');
const os = require('os');
const path = require('path');

describe('host env loader', () => {
  test('parses null-delimited env output even when shell rc prints noise', () => {
    const parsed = parseEnvNullOutput(Buffer.from(
      'welcome from shell rc\nANTHROPIC_BASE_URL=https://open.bigmodel.cn/api/anthropic\0'
      + 'ANTHROPIC_MODEL=glm-5.2\0'
      + 'PWD=/tmp\0'
      + 'BASH_FUNC_bad%%=() { echo no; }\0'
    ));

    expect(parsed).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic',
      ANTHROPIC_MODEL: 'glm-5.2',
    });
    expect(parsed).not.toHaveProperty('PWD');
    expect(parsed).not.toHaveProperty('BASH_FUNC_bad%%');
  });

  test('buildDaemonEnv aligns daemon with host shell defaults', () => {
    const result = buildDaemonEnv({
      HOME: '/home/test',
      PATH: '/usr/bin',
      CHATCC_MAX_CONCURRENT: '2',
    }, {
      loadHostEnv: () => ({
        source: '/bin/zsh -lic',
        env: {
          PATH: '/home/test/.npm-global/bin:/usr/bin',
          ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic',
          ANTHROPIC_MODEL: 'glm-5.2',
          CHATCC_MAX_CONCURRENT: '9',
        },
        attempts: [],
      }),
    });

    expect(result.env.PATH).toBe('/home/test/.npm-global/bin:/usr/bin');
    expect(result.env.ANTHROPIC_BASE_URL).toBe('https://open.bigmodel.cn/api/anthropic');
    expect(result.env.ANTHROPIC_MODEL).toBe('glm-5.2');
    expect(result.env.CHATCC_MAX_CONCURRENT).toBe('2');
    expect(result.env.CHATCC_HOST_ENV_APPLIED).toBe('/bin/zsh -lic');
    expect(result.addedKeys).toContain('ANTHROPIC_BASE_URL');
    expect(result.changedKeys).toContain('PATH');
  });

  test('buildDaemonEnv also loads explicit ~/.chatcc/agent.env overrides', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-agent-env-'));
    const envFile = path.join(dir, 'agent.env');
    fs.writeFileSync(envFile, [
      'ANTHROPIC_BASE_URL=https://open.bigmodel.cn/api/anthropic',
      'ANTHROPIC_MODEL=glm-5.2',
      'CHATCC_MAX_CONCURRENT=99',
    ].join('\n'));

    const result = buildDaemonEnv({
      HOME: '/home/test',
      PATH: '/usr/bin',
      CHATCC_MAX_CONCURRENT: '2',
    }, {
      loadHostEnv: () => ({
        source: '/bin/bash -lic',
        env: {
          PATH: '/home/test/.npm-global/bin:/usr/bin',
        },
        attempts: [],
      }),
      envFiles: [envFile],
    });

    expect(result.env.ANTHROPIC_BASE_URL).toBe('https://open.bigmodel.cn/api/anthropic');
    expect(result.env.ANTHROPIC_MODEL).toBe('glm-5.2');
    expect(result.env.CHATCC_MAX_CONCURRENT).toBe('2');
    expect(result.envFile).toBe(envFile);
  });

  test('parses agent.env dotenv content', () => {
    const parsed = parseDotEnvContent(`
      # Claude-compatible provider
      ANTHROPIC_BASE_URL=https://open.bigmodel.cn/api/anthropic
      ANTHROPIC_MODEL="glm-5.2"
      INVALID-KEY=no
    `);

    expect(parsed).toEqual({
      ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic',
      ANTHROPIC_MODEL: 'glm-5.2',
    });
  });

  test('can be disabled for debugging', () => {
    const result = buildDaemonEnv({
      CHATCC_LOAD_HOST_ENV: '0',
      PATH: '/usr/bin',
    }, {
      loadHostEnv: () => {
        throw new Error('should not load');
      },
    });

    expect(result.source).toBe('disabled');
    expect(result.env.PATH).toBe('/usr/bin');
    expect(result.env.CHATCC_HOST_ENV_APPLIED).toBe('disabled');
  });
});
