const {
  featureSupportError,
  protocolCompatibilityError,
  requiredCapabilityForMessage,
  senderSummary,
} = require('../src/protocol-compat');

describe('protocol compatibility', () => {
  test('rejects sender protocol below minimum', () => {
    const error = protocolCompatibilityError({
      v: 0,
      min_v: 0,
      request_id: 'req-old',
      session_id: 'sess-old',
    }, { current: 2, min: 2 });

    expect(error).toEqual(expect.objectContaining({
      reason: 'sender_too_old',
      request_id: 'req-old',
      session_id: 'sess-old',
      received_version: 0,
      min_version: 2,
    }));
    expect(error.received).toEqual({ protocol_version: 0, min_protocol_version: 0 });
    expect(error.required).toEqual({ protocol_version: 2, min_protocol_version: 2 });
  });

  test('rejects receiver too old when sender requires newer protocol', () => {
    const error = protocolCompatibilityError({
      v: 3,
      min_v: 3,
      request_id: 'req-new',
    }, { current: 2, min: 2 });

    expect(error).toEqual(expect.objectContaining({
      reason: 'receiver_too_old',
      request_id: 'req-new',
      required_version: 3,
      agent_version: 2,
    }));
    expect(error.received).toEqual({ protocol_version: 3, min_protocol_version: 3 });
    expect(error.required).toEqual({ protocol_version: 3, min_protocol_version: 3 });
  });

  test('accepts legacy messages that omit v/min_v only under v1 policy', () => {
    expect(protocolCompatibilityError({ cc_type: 'user_text', request_id: 'legacy' }, { current: 1, min: 1 }))
      .toBeNull();
  });
});

describe('sender summary', () => {
  test('extracts app version/protocol/capabilities for logging', () => {
    expect(senderSummary({
      v: 2,
      min_v: 2,
      sender: {
        kind: 'ios',
        version: '1.0.0',
        platform: 'ios',
        protocol_version: 2,
        min_protocol_version: 2,
        capabilities: ['file_download', 'runtime_select'],
      },
    })).toEqual({
      kind: 'ios',
      version: '1.0.0',
      platform: 'ios',
      protocol_version: 2,
      min_protocol_version: 2,
      capability_count: 2,
      capabilities: ['file_download', 'runtime_select'],
    });
  });

  test('falls back to envelope v/min_v for legacy sender payloads', () => {
    expect(senderSummary({ v: 2, min_v: 2 })).toEqual(expect.objectContaining({
      protocol_version: 2,
      min_protocol_version: 2,
      capability_count: 0,
    }));
  });
});

describe('feature compatibility', () => {
  test('maps known message types to required capabilities', () => {
    expect(requiredCapabilityForMessage({ cc_type: 'file_download_request' })).toBe('file_download');
    expect(requiredCapabilityForMessage({ cc_type: 'file_mkdir_request' })).toBe('file_mkdir');
    expect(requiredCapabilityForMessage({ cc_type: 'terminal_command' })).toBe('terminal_basic');
    expect(requiredCapabilityForMessage({ cc_type: 'terminal_command', advanced_mode: true })).toBe('terminal_pty');
    expect(requiredCapabilityForMessage({ cc_type: 'user_text', images: ['https://example.invalid/a.png'] })).toBe('image_input');
    expect(requiredCapabilityForMessage({ cc_type: 'user_text', content: 'hello' })).toBeNull();
    expect(requiredCapabilityForMessage({ cc_type: 'session_create', runtime: 'claude_code' })).toBeNull();
    expect(requiredCapabilityForMessage({ cc_type: 'session_create', runtime: 'other_runtime' })).toBe('runtime_select');
    expect(requiredCapabilityForMessage({ cc_type: 'skill_probe_request' })).toBe('skill_probe');
  });

  test('returns FEATURE_NOT_SUPPORTED when required capability is missing', () => {
    const error = featureSupportError({
      cc_type: 'file_download_request',
      request_id: 'fdown-1',
      session_id: 'sess-1',
    }, { file_download: false });

    expect(error).toEqual({
      ccType: 'error',
      payload: expect.objectContaining({
        type: 'feature_not_supported',
        code: 'FEATURE_NOT_SUPPORTED',
        feature: 'file_download',
        original_type: 'file_download_request',
        request_id: 'fdown-1',
        session_id: 'sess-1',
      }),
    });
  });

  test('accepts request when required capability is declared', () => {
    expect(featureSupportError(
      { cc_type: 'terminal_command', advanced_mode: true },
      { terminal_pty: true }
    )).toBeNull();
  });
});
