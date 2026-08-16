const {
  MAX_CUSTOM_DATA_BYTES,
  sanitizeOutgoingCustomMessage,
  jsonBytes,
  truncateUtf8,
} = require('../src/im-payload-budget');

describe('IM payload budget', () => {
  test('truncates by UTF-8 bytes without splitting multibyte characters', () => {
    const result = truncateUtf8('诸葛亮'.repeat(20), 10);

    expect(Buffer.byteLength(result.text, 'utf8')).toBeGreaterThan(10);
    expect(result.text).toContain('...[truncated');
    expect(result.truncated).toBe(true);
  });

  test('shrinks large Write tool payload under the IM custom data budget', () => {
    const envelope = {
      cc_type: 'agent_tool',
      v: 2,
      min_v: 2,
      sender: { kind: 'agent', version: 'test' },
      seq: 1,
      msg_id: 'msg-large',
      session_id: 'sess-large',
      request_id: 'req-large',
      tool_use_id: 'tool-large',
      tool: 'Write',
      state: 'executing',
      input: {
        file_path: '/tmp/large.md',
        content: '正文'.repeat(10000),
      },
      preview: '预览'.repeat(10000),
      output: '输出'.repeat(10000),
    };

    const sanitized = sanitizeOutgoingCustomMessage(envelope);

    expect(jsonBytes(sanitized)).toBeLessThanOrEqual(MAX_CUSTOM_DATA_BYTES);
    expect(sanitized.msg_id).toBe('msg-large');
    expect(sanitized.session_id).toBe('sess-large');
    expect(sanitized.request_id).toBe('req-large');
    expect(sanitized.tool_use_id).toBe('tool-large');
    expect(sanitized.input.file_path).toBe('/tmp/large.md');
    expect(sanitized.input.content_truncated).toBe(true);
  });

  test('uses emergency minimal payload for unknown oversized payloads', () => {
    const sanitized = sanitizeOutgoingCustomMessage({
      cc_type: 'unknown_big_payload',
      v: 2,
      min_v: 2,
      sender: { kind: 'agent', version: 'test' },
      seq: 1,
      msg_id: 'msg-unknown',
      session_id: 'sess-unknown',
      request_id: 'req-unknown',
      message: 'x'.repeat(50000),
    });

    expect(jsonBytes(sanitized)).toBeLessThanOrEqual(MAX_CUSTOM_DATA_BYTES);
    expect(sanitized.payload_truncated).toBe(true);
    expect(sanitized.msg_id).toBe('msg-unknown');
    expect(sanitized.message).toContain('...[truncated');
  });

  test('compacts oversized server_meta without dropping runtime lists', () => {
    const runtime = (id, label, ok = true) => ({
      id,
      label,
      command: `/very/long/path/${id}/bin/runtime`,
      command_source: 'path',
      command_resolved_path: `/very/long/path/${id}/bin/runtime`,
      binary_candidates: Array.from({ length: 8 }, (_, index) => ({
        command: `/candidate/${index}/${id}/bin/runtime`,
        source: 'path',
        executable: index === 0,
        resolved_path: index === 0 ? `/candidate/${index}/${id}/bin/runtime` : '',
        version: index === 0 ? 'runtime 1.2.3' : '',
        error: index === 0 ? '' : 'Not executable',
      })),
      version: 'runtime 1.2.3',
      adapter: 'cli_jsonl',
      adapter_status: ok ? 'available' : 'unavailable',
      adapter_reason: ok ? 'runtime_available' : 'runtime_missing',
      base_runtime: id.startsWith('codex') ? 'codex' : '',
      runtime_kind: id.startsWith('codex') ? 'codex_cli' : '',
      cli_mode: id.includes('direct') ? 'direct' : 'sandbox',
      model: 'gpt-5.5',
      sandbox: 'read-only',
      warning: '诊断'.repeat(500),
      provider_env_keys_present: Array.from({ length: 30 }, (_, index) => `PROVIDER_${index}`),
      sensitive_env_keys_present: Array.from({ length: 20 }, (_, index) => `SECRET_${index}`),
      setting_warnings: Array.from({ length: 20 }, (_, index) => `warning_${index}`),
      preflight_ok: ok,
      preflight_error: ok ? '' : 'runtime missing',
      capabilities: {
        streaming: true,
        file_read: true,
        file_tree: true,
        runtime_select: true,
        false_flag: false,
      },
    });

    const runtimes = [
      runtime('claude_code', 'Claude Code'),
      runtime('codex', 'Codex'),
      runtime('codex_cli_sandbox', 'Codex CLI - Sandbox'),
      runtime('codex_cli_direct', 'Codex CLI - Direct'),
      runtime('codex_desktop', 'Codex Desktop'),
    ];
    const sanitized = sanitizeOutgoingCustomMessage({
      cc_type: 'server_meta',
      v: 2,
      min_v: 2,
      sender: { kind: 'agent', version: 'test' },
      seq: 1,
      request_id: 'meta-large',
      hostname: 'supermicro',
      os: 'Linux 6.17.0-35-generic',
      agentVersion: '0.7.96',
      runtime: 'claude_code',
      runtime_label: 'Claude Code',
      runtime_version: '2.1.190 (Claude Code)',
      capabilities: { runtime_select: true, file_tree: true },
      runtime_capabilities: { runtime_select: true, file_tree: true },
      diagnostic_workspace: {
        path: '/Users/lc/.chatcc/diagnostic-workspace',
        name: 'ChatCC Diagnostic Workspace',
        kind: 'diagnostic',
      },
      runtimes,
      runtime_inventory: { version: 1, runtimes },
      skill_inventory: {
        version: 1,
        roots: [],
        skills: Array.from({ length: 80 }, (_, index) => ({
          id: `skill_${index}`,
          name: `Skill ${index}`,
          description: 'description'.repeat(80),
          install_path: `/skills/${index}`,
        })),
      },
    });

    expect(jsonBytes(sanitized)).toBeLessThanOrEqual(MAX_CUSTOM_DATA_BYTES);
    expect(sanitized.payload_truncated).toBe(true);
    expect(sanitized.agentVersion).toBe('0.7.96');
    expect(sanitized.diagnostic_workspace).toEqual(expect.objectContaining({
      path: '/Users/lc/.chatcc/diagnostic-workspace',
      name: 'ChatCC Diagnostic Workspace',
      kind: 'diagnostic',
    }));
    expect(sanitized.runtimes.map(item => item.id)).toEqual([
      'claude_code',
      'codex',
      'codex_cli_sandbox',
      'codex_cli_direct',
      'codex_desktop',
    ]);
    expect(sanitized.runtime_inventory.runtimes.map(item => item.id)).toEqual([
      'claude_code',
      'codex',
      'codex_cli_sandbox',
      'codex_cli_direct',
      'codex_desktop',
    ]);
    expect(sanitized.runtimes[1].capabilities).toEqual(expect.objectContaining({
      streaming: true,
      runtime_select: true,
    }));
    expect(sanitized.runtimes[1].capabilities.false_flag).toBeUndefined();
    expect(sanitized.runtime_inventory.runtimes[1].binary_candidates).toBeUndefined();
  });

  test('compacts server_meta under the smaller E2EE inner budget', () => {
    const runtimes = Array.from({ length: 18 }, (_, index) => ({
      id: `runtime-${index}`,
      label: `Runtime ${index}`,
      command: `/very/long/runtime/path/${index}/binary`,
      preflight_ok: index % 2 === 0,
      preflight_error: '诊断信息'.repeat(300),
      capabilities: { streaming: true, runtime_select: true },
    }));
    const sanitized = sanitizeOutgoingCustomMessage({
      cc_type: 'server_meta',
      v: 2,
      min_v: 2,
      sender: { kind: 'agent', version: 'test' },
      seq: 1,
      request_id: 'meta-e2ee-large',
      hostname: 'host',
      runtimes,
      runtime_inventory: { version: 1, runtimes },
      skill_inventory: { skills: Array.from({ length: 100 }, (_, index) => ({
        id: `skill-${index}`, description: 'description'.repeat(100),
      })) },
    }, 7 * 1024);

    expect(jsonBytes(sanitized)).toBeLessThanOrEqual(7 * 1024);
    expect(sanitized.cc_type).toBe('server_meta');
    expect(sanitized.request_id).toBe('meta-e2ee-large');
  });

  test('compacts large tool content under the smaller E2EE inner budget', () => {
    const sanitized = sanitizeOutgoingCustomMessage({
      cc_type: 'agent_tool',
      v: 2,
      min_v: 2,
      sender: { kind: 'agent', version: 'test' },
      seq: 1,
      msg_id: 'tool-e2ee-large',
      session_id: 'session-e2ee-large',
      request_id: 'request-e2ee-large',
      tool_use_id: 'tool-use-e2ee-large',
      tool: 'Edit',
      state: 'completed',
      input: { old_string: '旧'.repeat(10000), new_string: '新'.repeat(10000) },
      diff: Array.from({ length: 500 }, () => ({ type: 'add', content: '差异'.repeat(500) })),
      output: '输出'.repeat(10000),
    }, 7 * 1024);

    expect(jsonBytes(sanitized)).toBeLessThanOrEqual(7 * 1024);
    expect(sanitized.tool_use_id).toBe('tool-use-e2ee-large');
    expect(sanitized.tool).toBe('Edit');
    expect(sanitized.state).toBe('completed');
  });

  test('keeps truncated text for oversized stream payloads', () => {
    const sanitized = sanitizeOutgoingCustomMessage({
      cc_type: 'stream_chunk',
      v: 2,
      min_v: 2,
      sender: { kind: 'agent', version: 'test' },
      seq: 1,
      msg_id: 'msg-stream',
      session_id: 'sess-stream',
      request_id: 'req-stream',
      delta: '流'.repeat(50000),
    });

    expect(jsonBytes(sanitized)).toBeLessThanOrEqual(MAX_CUSTOM_DATA_BYTES);
    expect(sanitized.delta).toContain('...[truncated');
    expect(sanitized.delta_truncated).toBe(true);
    expect(sanitized.msg_id).toBe('msg-stream');
  });

  test('keeps truncated content for oversized agent_text payloads', () => {
    const sanitized = sanitizeOutgoingCustomMessage({
      cc_type: 'agent_text',
      v: 2,
      min_v: 2,
      sender: { kind: 'agent', version: 'test' },
      seq: 1,
      msg_id: 'msg-text',
      session_id: 'sess-text',
      request_id: 'req-text',
      content: '正文'.repeat(50000),
    });

    expect(jsonBytes(sanitized)).toBeLessThanOrEqual(MAX_CUSTOM_DATA_BYTES);
    expect(sanitized.content).toContain('...[truncated');
    expect(sanitized.content_truncated).toBe(true);
    expect(sanitized.msg_id).toBe('msg-text');
  });

  test.each([
    ['stream_chunk', 'delta'],
    ['agent_text', 'content'],
    ['stream_end', 'final_text'],
  ])('preserves %s.%s under a caller-provided payload budget', (ccType, field) => {
    const sanitized = sanitizeOutgoingCustomMessage({
      cc_type: ccType,
      v: 2,
      min_v: 2,
      sender: { kind: 'agent', version: 'test' },
      seq: 1,
      msg_id: 'msg-long',
      session_id: 'sess-long',
      request_id: 'req-long',
      [field]: '中文输出'.repeat(10000),
    }, 7 * 1024);

    expect(jsonBytes(sanitized)).toBeLessThanOrEqual(7 * 1024);
    expect(typeof sanitized[field]).toBe('string');
    expect(sanitized[field].length).toBeGreaterThan(0);
    expect(sanitized[`${field}_truncated`]).toBe(true);
  });
});
