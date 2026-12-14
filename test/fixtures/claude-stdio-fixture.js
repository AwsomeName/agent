#!/usr/bin/env node

const mode = process.argv[2] || 'result_exit';

function write(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function linger() {
  const timer = setInterval(() => {}, 1000);
  process.on('SIGTERM', () => {
    clearInterval(timer);
    process.exit(143);
  });
}

process.stdin.resume();

if (mode === 'result_exit') {
  write({ type: 'result', subtype: 'success', is_error: false, result: 'fixture done' });
  process.exitCode = 0;
} else if (mode === 'empty_result_exit') {
  write({ type: 'result', subtype: 'success', is_error: false, result: '' });
  process.exitCode = 0;
} else if (mode === 'result_linger') {
  write({ type: 'result', subtype: 'success', is_error: false, result: 'fixture linger result' });
  process.stdout.end();
  linger();
} else if (mode === 'stdout_half_close') {
  process.stdout.end();
  linger();
} else if (mode === 'assistant_result_exit') {
  write({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text: 'fixture streamed text' }] },
  });
  write({ type: 'result', subtype: 'success', is_error: false, result: 'fixture streamed text' });
  process.exitCode = 0;
} else if (mode === 'stderr_close_then_result') {
  process.stderr.end();
  write({ type: 'result', subtype: 'success', is_error: false, result: 'stderr close ignored' });
  process.exitCode = 0;
} else {
  process.stderr.write(`unknown fixture mode: ${mode}\n`);
  process.exitCode = 2;
}
