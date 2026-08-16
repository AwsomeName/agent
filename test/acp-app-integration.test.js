const path = require('path');
const { spawnSync } = require('child_process');

const runner = path.join(__dirname, 'fixtures', 'run-acp-app-integration.js');

describe('ACP App to runtime vertical slice', () => {
  test('routes text, Stop, and one-time approval through SessionStore and real ACP stdio', () => {
    const result = spawnSync(process.execPath, [runner], {
      cwd: path.join(__dirname, '..', '..'),
      encoding: 'utf8',
      timeout: 15_000,
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual(expect.objectContaining({
      ok: true,
      session: expect.objectContaining({
        clientID: 'ipad-client',
        runtime: 'fake_acp',
        runtimeSessionId: 'fake-acp-session-1',
      }),
      text: 'OK',
      textEndings: [expect.objectContaining({
        runtime: 'fake_acp',
        adapter: 'acp_v1',
        exit_code: 0,
        final_text: 'OK',
      })],
      stopEndings: [expect.objectContaining({
        runtime: 'fake_acp',
        adapter: 'acp_v1',
        code: 'ACP_CANCELLED',
        final_state: 'cancelled',
        exit_code: 1,
      })],
      cancelErrorCount: 0,
      approvalErrors: [expect.objectContaining({
        code: 'CONTROL_ALREADY_RESOLVED',
        tool_use_id: 'fake-shared-tool-id',
      })],
      permissionTools: expect.arrayContaining([
        expect.objectContaining({
          tool_use_id: 'fake-shared-tool-id',
          state: 'pending',
          requires_approval: true,
          requires_explicit_approval: false,
          tool_category: 'file_edit',
        }),
        expect.objectContaining({
          tool_use_id: 'fake-shared-tool-id',
          state: 'completed',
          output: 'fake-allow-once',
        }),
      ]),
      permissionEndings: [expect.objectContaining({
        runtime: 'fake_acp',
        adapter: 'acp_v1',
        exit_code: 0,
        final_text: 'fake-allow-once',
      })],
    }));
  });
});
