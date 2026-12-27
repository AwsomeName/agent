const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { workspaceID } = require('../src/workspace-discovery');

const CLI = path.resolve(__dirname, '../src/cli.js');
const bundled = require('../src/bundled-node-pty').loadBundledNodePty();
const TEST_NODE_PTY_MODULE = bundled.available
  ? bundled.packagePath
  : path.resolve(__dirname, '../node_modules/node-pty');
const realPtyTest = fs.existsSync(path.join(TEST_NODE_PTY_MODULE, 'package.json'))
  ? test
  : test.skip;

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeClaude(dir) {
  const file = path.join(dir, 'claude');
  fs.writeFileSync(file, [
    '#!/usr/bin/env node',
    "const fs = require('fs');",
    "const logFile = process.env.CHATCC_FAKE_CLAUDE_LOG || '';",
    "function log(line) { if (logFile) fs.appendFileSync(logFile, `${line}\\n`); }",
    "function emit(event) { process.stdout.write(`${JSON.stringify(event)}\\n`); }",
    "log(`CALL\\t${process.argv.slice(2).join('\\t')}`);",
    "if (process.argv[2] === '--version') {",
    "  console.log('2.1.250 (Claude Code)');",
    "  process.exit(0);",
    "}",
    "const scenario = process.env.CHATCC_FAKE_CLAUDE_SCENARIO || 'ok';",
    "let stdin = '';",
    "let emitted = false;",
    "function emitInit() { emit({ type: 'system', subtype: 'init', session_id: 'jsonl-runtime-session', model: 'test-model', claude_code_version: '2.1.250' }); }",
    "function finishOk(result = 'OK') { emit({ type: 'result', subtype: 'success', is_error: false, result }); process.exit(0); }",
    "function handleInput(chunk) {",
    "  stdin += chunk;",
    "  for (const line of String(chunk).split(/\\r?\\n/).filter(Boolean)) log(`STDIN\\t${line}`);",
    "  if (emitted) return;",
    "  emitted = true;",
    "  if (scenario === 'approval') {",
    "    emitInit();",
    "    emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-approve-1', name: 'Write', input: { file_path: 'approval.txt', content: 'ok' } }] } });",
    "    emit({ type: 'control_request', request_id: 'ctrl-approve-1', request: { subtype: 'can_use_tool', tool_name: 'Write', tool_input: { file_path: 'approval.txt', content: 'ok' } } });",
    "    return;",
    "  }",
    "  if (scenario === 'question') {",
    "    emitInit();",
    "    emit({ type: 'control_request', request_id: 'ctrl-question-1', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'ask-question-1', input: { questions: [{ question: '继续吗？', options: [{ label: '继续' }] }] } } });",
    "    return;",
    "  }",
    "  if (scenario === 'compact') {",
    "    emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'compact summary' }] } });",
    "    finishOk('compacted');",
    "    return;",
    "  }",
    "  if (scenario === 'long') {",
    "    emitInit();",
    "    emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'RUNNING' }] } });",
    "    setInterval(() => {}, 1000);",
    "    return;",
    "  }",
    "  emitInit();",
    "  finishOk('OK');",
    "}",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', handleInput);",
    "process.stdin.on('end', () => {",
    "  if (!emitted) { emitInit(); finishOk('OK'); }",
    "});",
    "const approvalTimeout = setTimeout(() => {",
    "  if (scenario === 'approval') { log('TIMEOUT\\tmissing_control_response'); process.exit(3); }",
    "}, 5000);",
    "approvalTimeout.unref();",
    "setInterval(() => {",
    "  if ((scenario === 'approval' || scenario === 'question') && stdin.includes('control_response')) {",
    "    clearTimeout(approvalTimeout);",
    "    const match = stdin.match(/\\\"request_id\\\":\\\"([^\\\"]+)\\\"/g) || [];",
    "    log(`CONTROL_RESPONSE_SEEN\\t${match.join(',')}`);",
    "    finishOk(scenario === 'question' ? 'ANSWERED' : 'APPROVED');",
    "  }",
    "}, 20).unref();",
    "process.on('SIGTERM', () => { log('SIGNAL\\tSIGTERM'); process.exit(143); });",
    '',
  ].join('\n'));
  fs.chmodSync(file, 0o755);
  return file;
}

function writeFakeCodex(dir) {
  const file = path.join(dir, 'codex');
  fs.writeFileSync(file, [
    '#!/usr/bin/env node',
    "const fs = require('fs');",
    "const logFile = process.env.CHATCC_FAKE_CODEX_LOG || '';",
    "function log(line) { if (logFile) fs.appendFileSync(logFile, `${line}\\n`); }",
    "function emit(event) { process.stdout.write(`${JSON.stringify(event)}\\n`); }",
    "log(`CALL\\t${process.argv.slice(2).join('\\t')}`);",
    "if (process.argv[2] === '--version') {",
    "  console.log('codex 0.99.0-test');",
    "  process.exit(0);",
    "}",
    "const scenario = process.env.CHATCC_FAKE_CODEX_SCENARIO || 'ok';",
    "if (scenario === 'long') {",
    "  emit({ type: 'thread.started', thread_id: 'codex-jsonl-thread' });",
    "  emit({ type: 'turn.started' });",
    "  emit({ type: 'item.completed', item: { id: 'msg-running', type: 'agent_message', text: 'CODEX RUNNING' } });",
    "  setInterval(() => {}, 1000);",
    "} else if (scenario === 'runtime_error') {",
    "  emit({ type: 'thread.started', thread_id: 'codex-jsonl-thread-error' });",
    "  emit({ type: 'turn.started' });",
    "  emit({ type: 'error', message: '{\"error\":{\"message\":\"model unsupported\"}}' });",
    "  emit({ type: 'turn.failed', error: { message: '{\"error\":{\"message\":\"model unsupported\"}}' } });",
    "  process.exit(1);",
    "} else if (scenario === 'process_error') {",
    "  emit({ type: 'thread.started', thread_id: 'codex-jsonl-thread-process-error' });",
    "  emit({ type: 'turn.started' });",
    "  process.stderr.write('sandbox denied\\n');",
    "  process.exit(2);",
    "} else if (scenario === 'parse_error') {",
    "  process.stdout.write('not-json\\n');",
    "  process.exit(0);",
    "} else {",
    "  emit({ type: 'thread.started', thread_id: 'codex-jsonl-thread' });",
    "  emit({ type: 'turn.started' });",
    "  emit({ type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: 'CODEX OK' } });",
    "  emit({ type: 'turn.completed', usage: { output_tokens: 2 } });",
    "  process.exit(0);",
    "}",
    "process.on('SIGTERM', () => { log('SIGNAL\\tSIGTERM'); process.exit(143); });",
    '',
  ].join('\n'));
  fs.chmodSync(file, 0o755);
  return file;
}

function runTransport({ inputLines, env, cwd, timeout = 10000 }) {
  return spawnSync(process.execPath, [CLI, 'test-transport'], {
    cwd,
    env,
    input: `${inputLines.map(line => JSON.stringify(line)).join('\n')}\n`,
    encoding: 'utf8',
    timeout,
    maxBuffer: 1024 * 1024,
  });
}

function parseJsonLines(stdout) {
  return String(stdout || '')
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

function operationIDFor(timestamp) {
  const time = Number(timestamp).toString(16).padStart(12, '0');
  return `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-000000000001`;
}

describe('Agent JSONL test transport black-box', () => {
  function createHarness(extraEnv = {}) {
    const home = fs.mkdtempSync(path.join(os.homedir(), '.chatcc-test-transport-home-'));
    const workspace = path.join(home, 'workspace');
    const binDir = tempDir('chatcc-test-transport-bin-');
    fs.mkdirSync(workspace, { recursive: true });
    const fakeClaude = writeFakeClaude(binDir);
    const fakeCodex = writeFakeCodex(binDir);
    const fakeClaudeLog = path.join(home, 'fake-claude.log');
    const fakeCodexLog = path.join(home, 'fake-codex.log');
    const stateDir = path.join(home, '.chatcc-test-transport-state');
    const env = {
      ...process.env,
      HOME: home,
      PATH: [binDir, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
      CHATCC_TEST_TRANSPORT: 'jsonl',
      CHATCC_TEST_TRANSPORT_DRAIN_MS: '5000',
      CHATCC_TEST_DIR: stateDir,
      CHATCC_LOAD_HOST_ENV: '0',
      CHATCC_RUNTIME: 'claude_code',
      CHATCC_CLAUDE_ADAPTER: 'cli',
      CLAUDE_CODE_BIN: fakeClaude,
      CHATCC_FAKE_CLAUDE_LOG: fakeClaudeLog,
      CHATCC_CODEX_BIN: fakeCodex,
      CHATCC_FAKE_CODEX_LOG: fakeCodexLog,
      ...extraEnv,
    };
    return { home, workspace, fakeClaudeLog, fakeCodexLog, stateDir, env };
  }

  test('routes session_create and user_text through a real CLI subprocess', () => {
    const { home, workspace, fakeClaudeLog, stateDir, env } = createHarness();

    const result = runTransport({
      cwd: workspace,
      env,
      inputLines: [
        {
          from: 'ipad-client',
          data: {
            cc_type: 'session_create',
            session_id: 'sess-jsonl',
            workspace_path: workspace,
          },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'user_text',
            session_id: 'sess-jsonl',
            request_id: 'req-jsonl',
            content: 'say ok',
          },
        },
      ],
    });

    expect(result.status).toBe(0);
    const events = parseJsonLines(result.stdout);
    expect(events[0]).toEqual(expect.objectContaining({ type: 'ready', transport: 'jsonl' }));
    const outbound = events.filter(event => event.type === 'outbound');
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'ipad-client',
      cc_type: 'session_response',
      payload: expect.objectContaining({
        status: 'ok',
        session_id: 'sess-jsonl',
        workspace_path: workspace,
      }),
    }));
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'ipad-client',
      cc_type: 'stream_start',
      payload: expect.objectContaining({
        request_id: 'req-jsonl',
        session_id: 'sess-jsonl',
      }),
    }));
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'ipad-client',
      cc_type: 'stream_end',
      payload: expect.objectContaining({
        request_id: 'req-jsonl',
        session_id: 'sess-jsonl',
        exit_code: 0,
        final_text: 'OK',
      }),
    }));
    const sessions = JSON.parse(fs.readFileSync(path.join(stateDir, 'sessions.json'), 'utf8'));
    expect(sessions['sess-jsonl']).toEqual(expect.objectContaining({
      clientID: 'ipad-client',
      workspacePath: workspace,
      runtimeSessionId: 'jsonl-runtime-session',
      claudeSessionId: 'jsonl-runtime-session',
    }));
    const calls = fs.readFileSync(fakeClaudeLog, 'utf8').trim().split('\n');
    const runtimeCall = calls.find(line => line.includes('--output-format\tstream-json'));
    expect(runtimeCall).toBeTruthy();
    expect(runtimeCall).toContain('--input-format\tstream-json');
    expect(runtimeCall).toContain('--permission-prompt-tool');
    expect(runtimeCall).not.toContain('\t-p');

    fs.rmSync(home, { recursive: true, force: true });
  });

  test('answers server_meta_request through the same local transport', () => {
    const { home, workspace, env } = createHarness();

    const result = runTransport({
      cwd: workspace,
      env,
      timeout: 20000,
      inputLines: [
        {
          from: 'ipad-client',
          data: {
            cc_type: 'server_meta_request',
            request_id: 'req-meta',
          },
        },
      ],
    });

    expect(result.status).toBe(0);
    const outbound = parseJsonLines(result.stdout).filter(event => event.type === 'outbound');
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'ipad-client',
      cc_type: 'server_meta',
      payload: expect.objectContaining({
        request_id: 'req-meta',
        agent_id: 'chatcc-test-agent',
        protocol_version: expect.any(Number),
        runtime_inventory: expect.objectContaining({
          version: 1,
          runtimes: expect.any(Array),
        }),
      }),
    }));

    fs.rmSync(home, { recursive: true, force: true });
  });

  realPtyTest('routes persistent workspace PTY through the shared test transport manager', async () => {
    const { home, workspace, env } = createHarness({
      CHATCC_WORKSPACES: '',
    });
    env.CHATCC_WORKSPACES = JSON.stringify([workspace]);
    env.CHATCC_TEST_TRANSPORT_DRAIN_MS = '7000';
    env.CHATCC_TEST_NODE_PTY_MODULE = TEST_NODE_PTY_MODULE;
    const canonicalWorkspace = fs.realpathSync(workspace);
    const shellPIDFile = path.join(workspace, 'pty-shell.pid');
    const child = spawn(process.execPath, [CLI, 'test-transport'], {
      cwd: workspace, env, timeout: 20_000, stdio: ['pipe', 'pipe', 'inherit'],
    });
    const closed = require('events').once(child, 'close');
    const lines = require('readline').createInterface({ input: child.stdout });
    const send = messages => {
      for (const message of messages) child.stdin.write(JSON.stringify(message) + '\n');
    };
    send([
      {
        from: 'test-client',
        data: {
          cc_type: 'session_create',
          request_id: 'pty-session-create',
          session_id: 'pty-session',
          workspace_id: workspaceID(canonicalWorkspace),
          workspace_path: canonicalWorkspace,
          workspace_restricted: true,
          project_mode: 'remote_workspace',
          runtime: 'claude_code',
        },
      },
      {
        from: 'test-client',
        data: {
          cc_type: 'terminal_pty_open',
          v: 2,
          min_v: 2,
          request_id: 'pty-open',
          trace_id: 'pty-open-trace',
          agent_id: 'chatcc-test-agent',
          terminal_id: 'pty-blackbox-terminal',
          session_id: 'pty-session',
          workspace_id: workspaceID(canonicalWorkspace),
          workspace_path: canonicalWorkspace,
          cols: 100,
          rows: 30,
          pty_protocol_version: 1,
        },
      },
      {
        from: 'test-client',
        data: {
          cc_type: 'terminal_pty_input',
          trace_id: 'pty-input-trace',
          terminal_id: 'pty-blackbox-terminal',
          input_seq: 1,
          data: `printf '%s' "$$" > "${shellPIDFile}"; printf "__PTY_PWD__:%s\\n" "$PWD"\r`,
        },
      },
    ]);
    // A cold shell may echo input well before executing it. Close only once
    // the workspace marker has actually arrived, even across output chunks.
    const outbound = [];
    let output = '';
    let closing = false;
    for await (const line of lines) {
      const event = JSON.parse(line);
      expect(event.type).not.toBe('drain_timeout');
      if (event.type !== 'outbound') continue;
      outbound.push(event);
      if (event.cc_type !== 'terminal_pty_output' || closing) continue;
      output += event.payload.data;
      if (!output.includes(`__PTY_PWD__:${canonicalWorkspace}`)) continue;
      closing = true;
      send([
        {
          from: 'test-client',
          data: {
            cc_type: 'terminal_pty_close',
            request_id: 'pty-close',
            trace_id: 'pty-close-trace',
            terminal_id: 'pty-blackbox-terminal',
          },
        },
        {
          type: 'wait_for_outbound',
          match: { cc_type: 'terminal_pty_close_response', request_id: 'pty-close' },
          timeout_ms: 5000,
        },
        { type: 'shutdown' },
      ]);
      child.stdin.end();
    }
    expect((await closed)[0]).toBe(0);
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'test-client',
      cc_type: 'terminal_pty_open_response',
      payload: expect.objectContaining({
        request_id: 'pty-open',
        trace_id: 'pty-open-trace',
        status: 'ok',
        agent_id: 'chatcc-test-agent',
        workspace_id: workspaceID(canonicalWorkspace),
        workspace_path: canonicalWorkspace,
      }),
    }));
    expect(outbound
      .filter(event => event.cc_type === 'terminal_pty_output')
      .map(event => event.payload.data)
      .join('')).toContain(`__PTY_PWD__:${canonicalWorkspace}`);
    expect(outbound).toContainEqual(expect.objectContaining({
      cc_type: 'terminal_pty_exit',
      payload: expect.objectContaining({
        terminal_id: 'pty-blackbox-terminal',
        reason: 'client_close',
        trace_id: 'pty-open-trace',
        terminal_seq: expect.any(Number),
      }),
    }));
    const shellPID = Number(fs.readFileSync(shellPIDFile, 'utf8').trim());
    expect(Number.isInteger(shellPID) && shellPID > 0).toBe(true);
    expect(() => process.kill(shellPID, 0)).toThrow();
    fs.rmSync(home, { recursive: true, force: true });
  }, 25_000);

  test('persists paired-channel file mutation receipts across test transport restart', () => {
    const { home, workspace, env } = createHarness({
      CHATCC_WORKSPACES: '',
    });
    env.CHATCC_WORKSPACES = JSON.stringify([workspace]);
    const canonicalWorkspace = fs.realpathSync(workspace);
    const target = path.join(canonicalWorkspace, 'blackbox-mutation.txt');
    fs.writeFileSync(target, 'before');
    const beforeHash = require('crypto').createHash('sha256').update('before').digest('hex');
    const afterHash = require('crypto').createHash('sha256').update('after').digest('hex');
    const now = Date.now();
    const request = {
      cc_type: 'file_write_request',
      v: 2,
      min_v: 2,
      mutation_v: 1,
      request_id: 'file-write-blackbox',
      trace_id: 'file-write-blackbox-trace',
      operation_id: operationIDFor(now),
      operation_created_at: now,
      operation_expires_at: now + 24 * 60 * 60 * 1000,
      agent_id: 'chatcc-test-agent',
      session_id: 'file-session',
      workspace_id: workspaceID(canonicalWorkspace),
      workspace_path: canonicalWorkspace,
      path: 'blackbox-mutation.txt',
      encoding: 'utf8',
      content_base64: Buffer.from('after').toString('base64'),
      total_bytes: 5,
      content_sha256: afterHash,
      expected_sha256: beforeHash,
    };

    const first = runTransport({
      cwd: workspace,
      env,
      timeout: 20_000,
      inputLines: [
        {
          from: 'test-client',
          data: {
            cc_type: 'session_create',
            request_id: 'file-session-create',
            session_id: 'file-session',
            workspace_id: workspaceID(canonicalWorkspace),
            workspace_path: canonicalWorkspace,
            workspace_restricted: true,
            project_mode: 'remote_workspace',
            runtime: 'claude_code',
          },
        },
        { from: 'test-client', data: request },
        { type: 'shutdown' },
      ],
    });

    expect(first.status).toBe(0);
    expect(fs.readFileSync(target, 'utf8')).toBe('after');
    const firstResponse = parseJsonLines(first.stdout).find(
      event => event.type === 'outbound' && event.cc_type === 'file_write_response'
    );
    expect(firstResponse?.payload).toEqual(expect.objectContaining({
      status: 'ok',
      replayed: false,
      operation_id: request.operation_id,
      sha256: afterHash,
    }));

    const second = runTransport({
      cwd: workspace,
      env,
      timeout: 20_000,
      inputLines: [
        { from: 'test-client', data: request },
        { type: 'shutdown' },
      ],
    });

    expect(second.status).toBe(0);
    expect(fs.readFileSync(target, 'utf8')).toBe('after');
    const replay = parseJsonLines(second.stdout).find(
      event => event.type === 'outbound' && event.cc_type === 'file_write_response'
    );
    expect(replay?.payload).toEqual(expect.objectContaining({
      status: 'ok',
      replayed: true,
      operation_id: request.operation_id,
      sha256: afterHash,
    }));

    fs.rmSync(home, { recursive: true, force: true });
  });

  test('keeps control messages responsive while runtime discovery is still blocked', () => {
    const { home, workspace, env } = createHarness({
      CHATCC_TEST_RUNTIME_PROBE_DELAY_MS: '30000',
      CHATCC_TEST_RUNTIME_REFRESH_BACKGROUND: '1',
    });
    const startedAt = Date.now();

    const result = runTransport({
      cwd: workspace,
      env,
      timeout: 5000,
      inputLines: [
        {
          from: 'ipad-client',
          data: {
            cc_type: 'server_meta_request',
            request_id: 'req-meta-during-refresh',
          },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'ping',
            request_id: 'req-ping-during-refresh',
          },
        },
      ],
    });

    expect(result.status).toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(5000);
    const outbound = parseJsonLines(result.stdout).filter(event => event.type === 'outbound');
    expect(outbound).toContainEqual(expect.objectContaining({
      cc_type: 'server_meta',
      payload: expect.objectContaining({
        request_id: 'req-meta-during-refresh',
        runtime_inventory: expect.objectContaining({
          refresh_state: 'refreshing',
        }),
      }),
    }));
    expect(outbound).toContainEqual(expect.objectContaining({
      cc_type: 'pong',
      payload: expect.objectContaining({
        request_id: 'req-ping-during-refresh',
      }),
    }));

    fs.rmSync(home, { recursive: true, force: true });
  });

  test('answers workspace_list_request with Agent-used workspaces', () => {
    const { home, workspace, env } = createHarness();
    env.CHATCC_WORKSPACES = JSON.stringify([workspace]);
    const result = runTransport({
      cwd: workspace,
      env,
      timeout: 20000,
      inputLines: [
        {
          from: 'studio-client',
          data: {
            cc_type: 'workspace_list_request',
            request_id: 'req-workspaces',
          },
        },
      ],
    });

    expect(result.status).toBe(0);
    const outbound = parseJsonLines(result.stdout).filter(event => event.type === 'outbound');
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'studio-client',
      cc_type: 'workspace_list_response',
      payload: expect.objectContaining({
        request_id: 'req-workspaces',
        agent_id: 'chatcc-test-agent',
        workspaces: [expect.objectContaining({
          path: workspace,
          exists: true,
        })],
      }),
    }));

    fs.rmSync(home, { recursive: true, force: true });
  });

  test('routes restricted workspace file reads through the real file service', () => {
    const { home, workspace, env } = createHarness();
    const filePath = path.join(workspace, 'agent-file-route.txt');
    fs.writeFileSync(filePath, 'file route ok\n', 'utf8');

    const result = runTransport({
      cwd: workspace,
      env,
      inputLines: [
        {
          from: 'ipad-client',
          data: {
            cc_type: 'session_create',
            request_id: 'req-file-session',
            session_id: 'sess-file-route',
            workspace_path: workspace,
            workspace_restricted: true,
          },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'file_read_request',
            request_id: 'req-file-read',
            session_id: 'sess-file-route',
            path: filePath,
          },
        },
      ],
    });

    expect(result.status).toBe(0);
    const outbound = parseJsonLines(result.stdout).filter(event => event.type === 'outbound');
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'ipad-client',
      cc_type: 'file_read_response',
      payload: expect.objectContaining({
        request_id: 'req-file-read',
        path: filePath,
        content: 'file route ok\n',
      }),
    }));

    fs.rmSync(home, { recursive: true, force: true });
  });

  test('routes terminal commands through the stored session workspace', () => {
    const { home, workspace, env } = createHarness();

    const result = runTransport({
      cwd: os.homedir(),
      env,
      inputLines: [
        {
          from: 'ipad-client',
          data: {
            cc_type: 'session_create',
            request_id: 'req-terminal-session',
            session_id: 'sess-terminal-route',
            workspace_path: workspace,
          },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'terminal_command',
            request_id: 'req-terminal-pwd',
            session_id: 'sess-terminal-route',
            workspace_path: workspace,
            content: 'pwd',
          },
        },
      ],
    });

    expect(result.status).toBe(0);
    const outbound = parseJsonLines(result.stdout).filter(event => event.type === 'outbound');
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'ipad-client',
      cc_type: 'terminal_output',
      payload: expect.objectContaining({
        request_id: 'req-terminal-pwd',
        session_id: 'sess-terminal-route',
        content: expect.stringContaining(workspace),
        exit_code: 0,
      }),
    }));

    fs.rmSync(home, { recursive: true, force: true });
  });

  test('answers capability_probe_request through the same local transport', () => {
    const { home, workspace, env } = createHarness();

    const result = runTransport({
      cwd: workspace,
      env,
      timeout: 20000,
      inputLines: [
        {
          from: 'android-client',
          data: {
            cc_type: 'capability_probe_request',
            request_id: 'req-capability-jsonl',
            trace_id: 'trace-capability-jsonl',
          },
        },
      ],
    });

    expect(result.status).toBe(0);
    const outbound = parseJsonLines(result.stdout).filter(event => event.type === 'outbound');
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'android-client',
      cc_type: 'capability_probe_response',
      payload: expect.objectContaining({
        request_id: 'req-capability-jsonl',
        client_id: 'android-client',
        traceId: 'trace-capability-jsonl',
        trace_id: 'trace-capability-jsonl',
        protocolVersion: expect.any(Number),
        protocol_version: expect.any(Number),
        capabilities: expect.objectContaining({
          file: expect.objectContaining({ read: true }),
          shell: expect.any(Object),
          agent: expect.objectContaining({ server_meta: true, capability_probe: true }),
          session: expect.objectContaining({ create: true }),
        }),
        runtime_probe: expect.objectContaining({
          version: 1,
        }),
        capability_probe_complete: true,
      }),
    }));
    const capabilityResponse = outbound.find(event => (
      event.cc_type === 'capability_probe_response'
      && event.payload?.request_id === 'req-capability-jsonl'
    ));
    expect(capabilityResponse.payload.runtime_probe).not.toHaveProperty('runtimes');

    fs.rmSync(home, { recursive: true, force: true });
  });

  test('routes tool approval response back to Claude control_response stdin', () => {
    const { home, workspace, fakeClaudeLog, env } = createHarness({
      CHATCC_FAKE_CLAUDE_SCENARIO: 'approval',
      CHATCC_TEST_TRANSPORT_DRAIN_MS: '1500',
    });

    const result = runTransport({
      cwd: workspace,
      env,
      inputLines: [
        {
          from: 'ipad-client',
          data: {
            cc_type: 'session_create',
            session_id: 'sess-approval',
            workspace_path: workspace,
          },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'user_text',
            session_id: 'sess-approval',
            request_id: 'req-approval',
            content: 'write a file',
            permissions: { default_mode: 'confirm_every' },
          },
        },
        {
          type: 'tool_approval_for_outbound',
          from: 'ipad-client',
          match: {
            cc_type: 'agent_tool',
            request_id: 'req-approval',
            state: 'pending',
            requires_approval: true,
          },
          data: {
            session_id: 'sess-approval',
            request_id: 'req-approval-allow',
            approved: true,
          },
        },
      ],
    });

    expect(result.status).toBe(0);
    const events = parseJsonLines(result.stdout);
    const outbound = events.filter(event => event.type === 'outbound');
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'ipad-client',
      cc_type: 'agent_tool',
      payload: expect.objectContaining({
        request_id: 'req-approval',
        session_id: 'sess-approval',
        tool_use_id: expect.stringMatching(/^[0-9a-f-]{36}$/i),
        state: 'pending',
        requires_approval: true,
      }),
    }));
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'ipad-client',
      cc_type: 'stream_end',
      payload: expect.objectContaining({
        request_id: 'req-approval',
        session_id: 'sess-approval',
        exit_code: 0,
        final_text: 'APPROVED',
      }),
    }));
    const fakeLog = fs.readFileSync(fakeClaudeLog, 'utf8');
    expect(fakeLog).toContain('CONTROL_RESPONSE_SEEN');
    expect(fakeLog).toContain('"type":"control_response"');
    expect(fakeLog).toContain('"request_id":"ctrl-approve-1"');

    fs.rmSync(home, { recursive: true, force: true });
  });

  test('rejects wrong-client tool approval without clearing the owner approval', () => {
    const { home, workspace, fakeClaudeLog, env } = createHarness({
      CHATCC_FAKE_CLAUDE_SCENARIO: 'approval',
      CHATCC_TEST_TRANSPORT_DRAIN_MS: '2500',
    });

    const result = runTransport({
      cwd: workspace,
      env,
      inputLines: [
        {
          from: 'ipad-client',
          data: {
            cc_type: 'session_create',
            session_id: 'sess-approval-owner',
            workspace_path: workspace,
          },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'user_text',
            session_id: 'sess-approval-owner',
            request_id: 'req-approval-owner',
            content: 'write a file',
            permissions: { default_mode: 'confirm_every' },
          },
        },
        {
          type: 'tool_approval_for_outbound',
          from: 'iphone-client',
          match: {
            cc_type: 'agent_tool',
            request_id: 'req-approval-owner',
            state: 'pending',
            requires_approval: true,
          },
          data: {
            session_id: 'sess-approval-owner',
            request_id: 'req-wrong-approval',
            approved: true,
          },
        },
        {
          type: 'tool_approval_for_outbound',
          from: 'ipad-client',
          match: {
            cc_type: 'agent_tool',
            request_id: 'req-approval-owner',
            state: 'pending',
            requires_approval: true,
          },
          data: {
            session_id: 'sess-approval-owner',
            request_id: 'req-owner-approval',
            approved: true,
          },
        },
      ],
    });

    expect(result.status).toBe(0);
    const outbound = parseJsonLines(result.stdout).filter(event => event.type === 'outbound');
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'iphone-client',
      cc_type: 'error',
      payload: expect.objectContaining({
        request_id: 'req-wrong-approval',
        type: 'tool_approval_failed',
      }),
    }));
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'ipad-client',
      cc_type: 'stream_end',
      payload: expect.objectContaining({
        request_id: 'req-approval-owner',
        exit_code: 0,
        final_text: 'APPROVED',
      }),
    }));
    const fakeLog = fs.readFileSync(fakeClaudeLog, 'utf8');
    expect(fakeLog).toContain('CONTROL_RESPONSE_SEEN');
    expect((fakeLog.match(/"type":"control_response"/g) || [])).toHaveLength(1);

    fs.rmSync(home, { recursive: true, force: true });
  });

  test('routes AskUserQuestion answers back to Claude control_response stdin', () => {
    const { home, workspace, fakeClaudeLog, env } = createHarness({
      CHATCC_FAKE_CLAUDE_SCENARIO: 'question',
      CHATCC_TEST_TRANSPORT_DRAIN_MS: '2500',
    });

    const result = runTransport({
      cwd: workspace,
      env,
      inputLines: [
        {
          from: 'ipad-client',
          data: {
            cc_type: 'session_create',
            session_id: 'sess-question',
            workspace_path: workspace,
          },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'user_text',
            session_id: 'sess-question',
            request_id: 'req-question',
            content: 'ask me',
            permissions: { default_mode: 'confirm_every' },
          },
        },
        {
          type: 'wait_for_outbound',
          match: { cc_type: 'user_question', request_id: 'req-question', tool_use_id: 'ask-question-1' },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'question_answer',
            session_id: 'sess-question',
            request_id: 'req-question-answer',
            tool_use_id: 'ask-question-1',
            answers: { '继续吗？': '继续' },
          },
        },
      ],
    });

    expect(result.status).toBe(0);
    const outbound = parseJsonLines(result.stdout).filter(event => event.type === 'outbound');
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'ipad-client',
      cc_type: 'user_question',
      payload: expect.objectContaining({
        request_id: 'req-question',
        session_id: 'sess-question',
        tool_use_id: 'ask-question-1',
      }),
    }));
    expect(outbound).not.toContainEqual(expect.objectContaining({
      cc_type: 'agent_tool',
      payload: expect.objectContaining({ tool_use_id: 'ask-question-1' }),
    }));
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'ipad-client',
      cc_type: 'stream_end',
      payload: expect.objectContaining({
        request_id: 'req-question',
        exit_code: 0,
        final_text: 'ANSWERED',
      }),
    }));
    const fakeLog = fs.readFileSync(fakeClaudeLog, 'utf8');
    expect(fakeLog).toContain('CONTROL_RESPONSE_SEEN');
    expect(fakeLog).toContain('"request_id":"ctrl-question-1"');

    fs.rmSync(home, { recursive: true, force: true });
  });

  test('routes cancel_generation to the active Claude process', () => {
    const { home, workspace, fakeClaudeLog, env } = createHarness({
      CHATCC_FAKE_CLAUDE_SCENARIO: 'long',
      CHATCC_TEST_TRANSPORT_DRAIN_MS: '1200',
    });

    const result = runTransport({
      cwd: workspace,
      env,
      inputLines: [
        {
          from: 'ipad-client',
          data: {
            cc_type: 'session_create',
            session_id: 'sess-cancel',
            workspace_path: workspace,
          },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'user_text',
            session_id: 'sess-cancel',
            request_id: 'req-cancel-run',
            content: 'keep running',
          },
        },
        {
          type: 'wait_for_outbound',
          match: { cc_type: 'stream_chunk', request_id: 'req-cancel-run', session_id: 'sess-cancel' },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'cancel_generation',
            session_id: 'sess-cancel',
            request_id: 'req-cancel',
          },
        },
      ],
    });

    expect(result.status).toBe(0);
    const events = parseJsonLines(result.stdout);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'handled',
      request_id: 'req-cancel',
      cc_type: 'cancel_generation',
      handled: true,
    }));
    expect(fs.readFileSync(fakeClaudeLog, 'utf8')).toContain('SIGNAL\tSIGTERM');

    fs.rmSync(home, { recursive: true, force: true });
  });

  test('routes compact_request through Claude compact mode when session has runtime context', () => {
    const { home, workspace, env } = createHarness({
      CHATCC_FAKE_CLAUDE_SCENARIO: 'compact',
      CHATCC_TEST_TRANSPORT_DRAIN_MS: '1200',
    });

    const result = runTransport({
      cwd: workspace,
      env,
      inputLines: [
        {
          from: 'ipad-client',
          data: {
            cc_type: 'session_create',
            session_id: 'sess-compact',
            workspace_path: workspace,
            runtime_session_id: 'jsonl-runtime-session',
          },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'compact_request',
            session_id: 'sess-compact',
            request_id: 'req-compact',
          },
        },
      ],
    });

    expect(result.status).toBe(0);
    const outbound = parseJsonLines(result.stdout).filter(event => event.type === 'outbound');
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'ipad-client',
      cc_type: 'compact_response',
      payload: expect.objectContaining({
        request_id: 'req-compact',
        success: true,
        summary: 'compact summary',
      }),
    }));

    fs.rmSync(home, { recursive: true, force: true });
  });

  test('routes Codex runtime session_create and user_text through real CLI JSONL subprocess', () => {
    const { home, workspace, fakeCodexLog, stateDir, env } = createHarness({
      CHATCC_RUNTIME: 'codex_cli_sandbox',
      CHATCC_TEST_TRANSPORT_DRAIN_MS: '2500',
    });

    const result = runTransport({
      cwd: workspace,
      env,
      inputLines: [
        {
          from: 'ipad-client',
          data: {
            cc_type: 'session_create',
            session_id: 'sess-codex',
            workspace_path: workspace,
            runtime: 'codex_cli_sandbox',
          },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'user_text',
            session_id: 'sess-codex',
            request_id: 'req-codex',
            content: 'say ok from codex',
          },
        },
      ],
    });

    expect(result.status).toBe(0);
    const outbound = parseJsonLines(result.stdout).filter(event => event.type === 'outbound');
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'ipad-client',
      cc_type: 'session_response',
      payload: expect.objectContaining({
        status: 'ok',
        session_id: 'sess-codex',
        runtime: 'codex_cli_sandbox',
      }),
    }));
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'ipad-client',
      cc_type: 'agent_text',
      payload: expect.objectContaining({
        request_id: 'req-codex',
        session_id: 'sess-codex',
        runtime: 'codex',
        content: 'CODEX OK',
      }),
    }));
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'ipad-client',
      cc_type: 'stream_end',
      payload: expect.objectContaining({
        request_id: 'req-codex',
        session_id: 'sess-codex',
        runtime: 'codex',
        exit_code: 0,
        final_text: 'CODEX OK',
        runtime_session_id: 'codex-jsonl-thread',
      }),
    }));
    const sessions = JSON.parse(fs.readFileSync(path.join(stateDir, 'sessions.json'), 'utf8'));
    expect(sessions['sess-codex']).toEqual(expect.objectContaining({
      clientID: 'ipad-client',
      workspacePath: workspace,
      runtime: 'codex_cli_sandbox',
      runtimeSessionId: 'codex-jsonl-thread',
    }));
    const calls = fs.readFileSync(fakeCodexLog, 'utf8').trim().split('\n');
    const runtimeCall = calls.find(line => line.includes('CALL\texec\t--json'));
    expect(runtimeCall).toBeTruthy();
    expect(runtimeCall).toContain('--skip-git-repo-check');
    expect(runtimeCall).toContain('--sandbox\tread-only');
    expect(runtimeCall).toContain('-C\t' + workspace);

    fs.rmSync(home, { recursive: true, force: true });
  });

  test('routes Codex runtime_error JSONL to visible stream_end failure', () => {
    const { home, workspace, env } = createHarness({
      CHATCC_RUNTIME: 'codex_cli_sandbox',
      CHATCC_FAKE_CODEX_SCENARIO: 'runtime_error',
      CHATCC_TEST_TRANSPORT_DRAIN_MS: '2500',
    });

    const result = runTransport({
      cwd: workspace,
      env,
      inputLines: [
        {
          from: 'ipad-client',
          data: {
            cc_type: 'session_create',
            session_id: 'sess-codex-error',
            workspace_path: workspace,
            runtime: 'codex_cli_sandbox',
          },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'user_text',
            session_id: 'sess-codex-error',
            request_id: 'req-codex-error',
            content: 'fail from codex',
          },
        },
      ],
    });

    expect(result.status).toBe(0);
    const outbound = parseJsonLines(result.stdout).filter(event => event.type === 'outbound');
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'ipad-client',
      cc_type: 'agent_text',
      payload: expect.objectContaining({
        request_id: 'req-codex-error',
        runtime: 'codex',
        content: 'model unsupported',
      }),
    }));
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'ipad-client',
      cc_type: 'stream_end',
      payload: expect.objectContaining({
        request_id: 'req-codex-error',
        runtime: 'codex',
        exit_code: 1,
        final_state: 'runtime_error',
        error: 'model unsupported',
        runtime_session_id: 'codex-jsonl-thread-error',
      }),
    }));

    fs.rmSync(home, { recursive: true, force: true });
  });

  test('routes Codex process exit without terminal JSONL to process_error', () => {
    const { home, workspace, env } = createHarness({
      CHATCC_RUNTIME: 'codex_cli_sandbox',
      CHATCC_FAKE_CODEX_SCENARIO: 'process_error',
      CHATCC_TEST_TRANSPORT_DRAIN_MS: '2500',
    });

    const result = runTransport({
      cwd: workspace,
      env,
      inputLines: [
        {
          from: 'ipad-client',
          data: {
            cc_type: 'session_create',
            session_id: 'sess-codex-process-error',
            workspace_path: workspace,
            runtime: 'codex_cli_sandbox',
          },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'user_text',
            session_id: 'sess-codex-process-error',
            request_id: 'req-codex-process-error',
            content: 'process fail from codex',
          },
        },
      ],
    });

    expect(result.status).toBe(0);
    const outbound = parseJsonLines(result.stdout).filter(event => event.type === 'outbound');
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'ipad-client',
      cc_type: 'stream_end',
      payload: expect.objectContaining({
        request_id: 'req-codex-process-error',
        runtime: 'codex',
        exit_code: 1,
        final_state: 'process_error',
        code: 'CODEX_PROCESS_EXIT',
        error: 'sandbox denied\n',
      }),
    }));

    fs.rmSync(home, { recursive: true, force: true });
  });

  test('routes Codex malformed JSONL to parse_error', () => {
    const { home, workspace, env } = createHarness({
      CHATCC_RUNTIME: 'codex_cli_sandbox',
      CHATCC_FAKE_CODEX_SCENARIO: 'parse_error',
      CHATCC_TEST_TRANSPORT_DRAIN_MS: '2500',
    });

    const result = runTransport({
      cwd: workspace,
      env,
      inputLines: [
        {
          from: 'ipad-client',
          data: {
            cc_type: 'session_create',
            session_id: 'sess-codex-parse-error',
            workspace_path: workspace,
            runtime: 'codex_cli_sandbox',
          },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'user_text',
            session_id: 'sess-codex-parse-error',
            request_id: 'req-codex-parse-error',
            content: 'parse fail from codex',
          },
        },
      ],
    });

    expect(result.status).toBe(0);
    const outbound = parseJsonLines(result.stdout).filter(event => event.type === 'outbound');
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'ipad-client',
      cc_type: 'stream_end',
      payload: expect.objectContaining({
        request_id: 'req-codex-parse-error',
        runtime: 'codex',
        exit_code: 1,
        final_state: 'parse_error',
        code: 'CODEX_JSONL_PARSE_ERROR',
      }),
    }));

    fs.rmSync(home, { recursive: true, force: true });
  });

  test('routes cancel_generation to the active Codex process', () => {
    const { home, workspace, fakeCodexLog, env } = createHarness({
      CHATCC_RUNTIME: 'codex_cli_sandbox',
      CHATCC_FAKE_CODEX_SCENARIO: 'long',
      CHATCC_TEST_TRANSPORT_DRAIN_MS: '2500',
    });

    const result = runTransport({
      cwd: workspace,
      env,
      inputLines: [
        {
          from: 'ipad-client',
          data: {
            cc_type: 'session_create',
            session_id: 'sess-codex-cancel',
            workspace_path: workspace,
            runtime: 'codex_cli_sandbox',
          },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'user_text',
            session_id: 'sess-codex-cancel',
            request_id: 'req-codex-cancel-run',
            content: 'keep codex running',
          },
        },
        {
          type: 'wait_for_outbound',
          match: { cc_type: 'agent_text', request_id: 'req-codex-cancel-run', session_id: 'sess-codex-cancel' },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'cancel_generation',
            session_id: 'sess-codex-cancel',
            request_id: 'req-codex-cancel',
          },
        },
      ],
    });

    expect(result.status).toBe(0);
    const events = parseJsonLines(result.stdout);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'handled',
      request_id: 'req-codex-cancel',
      cc_type: 'cancel_generation',
      handled: true,
    }));
    const outbound = events.filter(event => event.type === 'outbound');
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'ipad-client',
      cc_type: 'stream_end',
      payload: expect.objectContaining({
        request_id: 'req-codex-cancel-run',
        runtime: 'codex',
        code: 'CODEX_CANCELLED',
        final_state: 'cancelled',
      }),
    }));
    expect(fs.readFileSync(fakeCodexLog, 'utf8')).toContain('SIGNAL\tSIGTERM');

    fs.rmSync(home, { recursive: true, force: true });
  });

  test('serializes same-runtime requests when the runtime queue is full', () => {
    const { home, workspace, fakeClaudeLog, env } = createHarness({
      CHATCC_FAKE_CLAUDE_SCENARIO: 'long',
      CHATCC_TEST_MAX_CONCURRENT: '1',
      CHATCC_TEST_TRANSPORT_DRAIN_MS: '5000',
    });

    const result = runTransport({
      cwd: workspace,
      env,
      timeout: 20000,
      inputLines: [
        {
          from: 'ipad-client',
          data: {
            cc_type: 'session_create',
            session_id: 'sess-queue-a',
            workspace_path: workspace,
          },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'session_create',
            session_id: 'sess-queue-b',
            workspace_path: workspace,
          },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'user_text',
            session_id: 'sess-queue-a',
            request_id: 'req-queue-a',
            content: 'keep first claude running',
          },
        },
        {
          type: 'wait_for_outbound',
          match: { cc_type: 'stream_chunk', request_id: 'req-queue-a', session_id: 'sess-queue-a' },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'user_text',
            session_id: 'sess-queue-b',
            request_id: 'req-queue-b',
            content: 'second claude waits',
          },
        },
        {
          type: 'wait_for_outbound',
          timeout_ms: 250,
          match: { cc_type: 'stream_chunk', request_id: 'req-queue-b', session_id: 'sess-queue-b' },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'cancel_generation',
            session_id: 'sess-queue-a',
            request_id: 'req-queue-cancel-a',
          },
        },
        {
          type: 'wait_for_outbound',
          match: { cc_type: 'stream_chunk', request_id: 'req-queue-b', session_id: 'sess-queue-b' },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'cancel_generation',
            session_id: 'sess-queue-b',
            request_id: 'req-queue-cancel-b',
          },
        },
      ],
    });

    expect(result.status).toBe(0);
    const events = parseJsonLines(result.stdout);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'wait_result',
      ok: false,
      match: expect.objectContaining({
        cc_type: 'stream_chunk',
        request_id: 'req-queue-b',
      }),
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'wait_result',
      ok: true,
      match: expect.objectContaining({
        cc_type: 'stream_chunk',
        request_id: 'req-queue-b',
      }),
    }));
    const fakeLog = fs.readFileSync(fakeClaudeLog, 'utf8');
    expect((fakeLog.match(/SIGNAL\tSIGTERM/g) || []).length).toBeGreaterThanOrEqual(2);

    fs.rmSync(home, { recursive: true, force: true });
  });

  test('does not block Codex behind an active Claude runtime', () => {
    const { home, workspace, fakeClaudeLog, env } = createHarness({
      CHATCC_FAKE_CLAUDE_SCENARIO: 'long',
      CHATCC_TEST_MAX_CONCURRENT: '1',
      CHATCC_TEST_TRANSPORT_DRAIN_MS: '5000',
    });

    const result = runTransport({
      cwd: workspace,
      env,
      inputLines: [
        {
          from: 'ipad-client',
          data: {
            cc_type: 'session_create',
            session_id: 'sess-cross-claude',
            workspace_path: workspace,
          },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'session_create',
            session_id: 'sess-cross-codex',
            workspace_path: workspace,
            runtime: 'codex_cli_sandbox',
          },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'user_text',
            session_id: 'sess-cross-claude',
            request_id: 'req-cross-claude',
            content: 'keep claude running',
          },
        },
        {
          type: 'wait_for_outbound',
          match: { cc_type: 'stream_chunk', request_id: 'req-cross-claude', session_id: 'sess-cross-claude' },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'user_text',
            session_id: 'sess-cross-codex',
            request_id: 'req-cross-codex',
            content: 'codex should not wait for claude',
          },
        },
        {
          type: 'wait_for_outbound',
          match: { cc_type: 'stream_end', request_id: 'req-cross-codex', session_id: 'sess-cross-codex' },
        },
        {
          from: 'ipad-client',
          data: {
            cc_type: 'cancel_generation',
            session_id: 'sess-cross-claude',
            request_id: 'req-cross-cancel-claude',
          },
        },
      ],
    });

    expect(result.status).toBe(0);
    const events = parseJsonLines(result.stdout);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'wait_result',
      ok: true,
      match: expect.objectContaining({
        cc_type: 'stream_end',
        request_id: 'req-cross-codex',
      }),
    }));
    const outbound = events.filter(event => event.type === 'outbound');
    expect(outbound).toContainEqual(expect.objectContaining({
      to: 'ipad-client',
      cc_type: 'stream_end',
      payload: expect.objectContaining({
        request_id: 'req-cross-codex',
        session_id: 'sess-cross-codex',
        runtime: 'codex',
        exit_code: 0,
        final_text: 'CODEX OK',
      }),
    }));
    expect(fs.readFileSync(fakeClaudeLog, 'utf8')).toContain('SIGNAL\tSIGTERM');

    fs.rmSync(home, { recursive: true, force: true });
  });

  test('refuses to run unless explicitly enabled', () => {
    const result = spawnSync(process.execPath, [CLI, 'test-transport'], {
      env: {
        ...process.env,
        CHATCC_TEST_TRANSPORT: '',
      },
      encoding: 'utf8',
      timeout: 5000,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('CHATCC_TEST_TRANSPORT=jsonl');
  });
});
