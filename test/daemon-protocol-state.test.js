const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  STATE_LOCK_PROTOCOL,
  assertDaemonLockProtocol,
  publishDaemonProtocol,
  readDaemonProtocol,
} = require('../src/daemon-protocol-state');

describe('daemon lock protocol state', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-daemon-protocol-'));
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('publishes a complete persistent protocol marker', () => {
    const owner = publishDaemonProtocol(dir, {
      pid: 12345,
      randomUUID: () => 'daemon-owner-token-123456',
    });
    expect(readDaemonProtocol(dir)).toMatchObject({
      pid: 12345,
      owner_token: owner.token,
      state_lock_protocol: STATE_LOCK_PROTOCOL,
    });
    expect(assertDaemonLockProtocol(dir, 12345)).toMatchObject({
      state_lock_protocol: STATE_LOCK_PROTOCOL,
    });
    expect(fs.statSync(path.join(dir, 'daemon-protocol.json')).mode & 0o777).toBe(0o600);
  });

  test.each([
    ['missing marker', null],
    ['wrong daemon pid', { pid: 54321, state_lock_protocol: STATE_LOCK_PROTOCOL }],
    ['old protocol', { pid: 12345, state_lock_protocol: 'fixed-path-v1' }],
  ])('requires restart for %s before pairing state may change', (_label, marker) => {
    if (marker) {
      fs.writeFileSync(path.join(dir, 'daemon-protocol.json'), JSON.stringify({
        version: 1,
        owner_token: 'daemon-owner-token-123456',
        ...marker,
      }));
    }
    expect(() => assertDaemonLockProtocol(dir, 12345))
      .toThrow(expect.objectContaining({ code: 'AGENT_LOCK_PROTOCOL_RESTART_REQUIRED' }));
  });
});
