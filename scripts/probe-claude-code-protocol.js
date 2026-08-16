#!/usr/bin/env node

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const {
  CLAUDE_CODE_PROTOCOL_PROFILES,
  adapterProfileForClaudeCodeVersion,
  extractRuntimeMetadata,
} = require('../src/claude-adapter');

function parseArgs(argv) {
  const args = {
    command: process.env.CLAUDE_CODE_BIN || 'claude',
    cwd: process.cwd(),
    timeoutMs: 120000,
    output: '',
  };

  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--command') args.command = argv[++i];
    else if (arg === '--cwd') args.cwd = argv[++i];
    else if (arg === '--timeout-ms') args.timeoutMs = Number(argv[++i]) || args.timeoutMs;
    else if (arg === '--output') args.output = argv[++i];
    else if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    }
  }

  return args;
}

function printHelp() {
  console.log(`Usage:
  node scripts/probe-claude-code-protocol.js [--cwd DIR] [--command claude] [--timeout-ms 120000] [--output protocol-report.json]

Runs Claude Code with:
  claude --output-format stream-json --verbose --input-format stream-json --permission-prompt-tool stdio

Never uses claude -p. The probe sends stream-json user events through stdin,
records stdout event shapes, and answers supported control requests safely.
`);
}

function lineReader(stream, onLine) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    while (true) {
      const idx = buffer.indexOf('\n');
      if (idx < 0) break;
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      onLine(line);
    }
  });
  stream.on('end', () => {
    if (buffer.trim()) onLine(buffer);
  });
}

function writeJson(proc, payload) {
  proc.stdin.write(`${JSON.stringify(payload)}\n`);
}

function controlRequestInfo(event) {
  const req = event?.request || {};
  return {
    requestId: event?.request_id || req.request_id || '',
    subtype: req.subtype || '',
    toolName: req.tool_name || '',
    toolInput: req.tool_input || req.input || {},
    hasTopLevelRequestId: !!event?.request_id,
    hasNestedRequestId: !!req.request_id,
    inputField: req.tool_input ? 'tool_input' : (req.input ? 'input' : ''),
    requestKeys: Object.keys(req).sort(),
  };
}

function safeControlResponse(event) {
  const info = controlRequestInfo(event);
  if (!info.requestId) return null;

  if (info.subtype === 'can_use_tool' && info.toolName === 'Bash') {
    const command = String(info.toolInput.command || '').trim();
    if (command === 'pwd') {
      return { behavior: 'allow', updatedInput: {} };
    }
    return { behavior: 'deny', message: `Probe only allows Bash command "pwd"; got: ${command.slice(0, 120)}` };
  }

  if (info.subtype === 'permission' && info.toolName === 'Bash') {
    const command = String(info.toolInput.command || '').trim();
    if (command === 'pwd') {
      return { behavior: 'allow', updatedInput: {} };
    }
    return { behavior: 'deny', message: `Probe only allows Bash command "pwd"; got: ${command.slice(0, 120)}` };
  }

  if (info.subtype === 'can_use_tool' && info.toolName === 'AskUserQuestion') {
    const questions = Array.isArray(info.toolInput.questions) ? info.toolInput.questions : [];
    const answers = {};
    for (const q of questions) {
      const question = q?.question || q?.id || 'question';
      const firstOption = Array.isArray(q?.options) ? q.options[0] : null;
      answers[question] = firstOption?.label || 'OK';
    }
    return {
      behavior: 'allow',
      updatedInput: {
        ...info.toolInput,
        questions,
        answers,
        annotations: {},
      },
    };
  }

  return {
    behavior: 'deny',
    message: `Probe denied unsupported control request: subtype=${info.subtype || '<empty>'} tool=${info.toolName || '<empty>'}`,
  };
}

function summarizeEvent(event) {
  const summary = {
    type: event?.type || '',
    keys: Object.keys(event || {}).sort(),
  };

  if (event?.type === 'assistant') {
    const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
    summary.contentTypes = blocks.map(block => block?.type || '').filter(Boolean);
    summary.toolNames = blocks.filter(block => block?.type === 'tool_use').map(block => block.name || '');
  }

  if (event?.type === 'user') {
    const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
    summary.contentTypes = blocks.map(block => block?.type || '').filter(Boolean);
  }

  if (event?.type === 'control_request' || event?.type === 'sdk_control_request') {
    Object.assign(summary, controlRequestInfo(event));
  }

  if (event?.type === 'system') {
    summary.subtype = event.subtype || '';
    summary.hasSessionId = !!event.session_id;
  }

  if (event?.type === 'result') {
    summary.hasResult = typeof event.result === 'string';
    summary.isError = /^API Error:/i.test(String(event.result || ''));
  }

  return summary;
}

function uniqueShapes(events) {
  const seen = new Map();
  for (const event of events) {
    const shape = summarizeEvent(event);
    const key = JSON.stringify(shape);
    seen.set(key, { ...shape, count: (seen.get(key)?.count || 0) + 1 });
  }
  return [...seen.values()];
}

function runtimeMetadataFromEvents(events) {
  const system = events.find(event => event?.type === 'system' && (event.claude_code_version || event.version || event.session_id)) || {};
  const metadata = extractRuntimeMetadata(system);
  return {
    ...metadata,
    adapter_profile: metadata.adapter_profile || adapterProfileForClaudeCodeVersion(metadata.claude_code_version) || CLAUDE_CODE_PROTOCOL_PROFILES.UNKNOWN,
    probe_time: new Date().toISOString(),
    node_version: process.version,
    platform: process.platform,
  };
}

function probeFailures(report) {
  const failures = [];
  if (report.signal) failures.push(`child_process_signal:${report.signal}`);
  if (typeof report.exitCode === 'number' && report.exitCode !== 0) failures.push(`child_process_exit:${report.exitCode}`);
  if (report.parseErrors.length) failures.push('parse_errors');
  if (!report.events.some(event => event?.type === 'result')) failures.push('missing_result_event');
  if (report.events.some(event => event?.type === 'result' && /^API Error:/i.test(String(event.result || '')))) {
    failures.push('api_error_result');
  }
  if (report.controls.length === 0) failures.push('missing_control_request');
  return failures;
}

function runProbe({ command, cwd, timeoutMs }) {
  return new Promise((resolve) => {
    const probeSettings = JSON.stringify({
      permissions: {
        ask: ['Bash(*)'],
        defaultMode: 'default',
      },
    });
    const args = [
      '--output-format', 'stream-json',
      '--verbose',
      '--input-format', 'stream-json',
      '--permission-prompt-tool', 'stdio',
      '--permission-mode', 'default',
      '--settings', probeSettings,
    ];
    const proc = spawn(command, args, {
      cwd,
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const events = [];
    const parseErrors = [];
    const stderr = [];
    const controls = [];
    let closed = false;

    const timer = setTimeout(() => {
      if (!closed) {
        proc.kill('SIGKILL');
      }
    }, timeoutMs);

    lineReader(proc.stdout, (line) => {
      if (!line.trim()) return;
      try {
        const event = JSON.parse(line);
        events.push(event);
        if (event.type === 'result' || event.type === 'error') {
          try { proc.stdin.end(); } catch {}
        }
        if (event.type === 'control_request' || event.type === 'sdk_control_request') {
          const info = controlRequestInfo(event);
          const response = safeControlResponse(event);
          controls.push({ ...info, response });
          if (info.requestId && response) {
            writeJson(proc, {
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: info.requestId,
                response,
              },
            });
          }
        }
      } catch (e) {
        parseErrors.push({ error: e.message, line: line.slice(0, 500) });
      }
    });

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', chunk => stderr.push(chunk));

    proc.on('close', (code, signal) => {
      closed = true;
      clearTimeout(timer);
      resolve({
        command,
        args,
        cwd,
        exitCode: code,
        signal,
        runtimeMetadata: runtimeMetadataFromEvents(events),
        events,
        eventShapes: uniqueShapes(events),
        controls,
        parseErrors,
        stderr: stderr.join('').slice(0, 4000),
      });
    });

    writeJson(proc, {
      type: 'user',
      message: {
        role: 'user',
        content: [{
          type: 'text',
          text: '协议探针测试：请先只回复一小句“开始测试”，然后执行 Bash 工具命令 pwd，最后总结当前目录。不要执行 pwd 以外的命令。',
        }],
      },
    });
  });
}

async function main() {
  const args = parseArgs(process.argv);
  const report = await runProbe(args);
  const failures = probeFailures(report);
  const printable = {
    ok: failures.length === 0,
    failures,
    command: report.command,
    args: report.args,
    cwd: report.cwd,
    exitCode: report.exitCode,
    signal: report.signal,
    runtimeMetadata: report.runtimeMetadata,
    eventShapes: report.eventShapes,
    controls: report.controls,
    parseErrors: report.parseErrors,
    stderr: report.stderr,
  };

  if (args.output) {
    const outPath = path.resolve(args.output);
    fs.writeFileSync(outPath, JSON.stringify(printable, null, 2));
    console.log(`Wrote protocol report: ${outPath}`);
  }

  console.log(JSON.stringify(printable, null, 2));
  if (failures.length) process.exitCode = report.parseErrors.length ? 2 : 3;
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exit(1);
});
