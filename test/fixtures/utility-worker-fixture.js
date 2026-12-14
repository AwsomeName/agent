const { spawnSync } = require('child_process');

function visibleKeys(keys, env) {
  return keys.filter(key => Object.prototype.hasOwnProperty.call(env, key));
}

process.on('message', (message = {}) => {
  if (message.type !== 'job') return;
  if (message.kind === 'crash') {
    process.exit(23);
    return;
  }
  if (message.kind === 'block') {
    const delayMs = Number(message.payload?.delay_ms || 100);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
  }
  if (message.kind === 'env_snapshot') {
    const keys = Array.isArray(message.payload?.keys) ? message.payload.keys : [];
    const script = 'const keys=JSON.parse(process.argv[1]);'
      + 'process.stdout.write(JSON.stringify(keys.filter(key=>Object.prototype.hasOwnProperty.call(process.env,key))))';
    const descendant = spawnSync(process.execPath, ['-e', script, JSON.stringify(keys)], {
      encoding: 'utf8',
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    process.send({
      type: 'result',
      job_id: message.job_id,
      result: {
        visible_keys: visibleKeys(keys, process.env),
        descendant_visible_keys: JSON.parse(descendant.stdout || '[]'),
        descendant_status: descendant.status,
      },
    });
    return;
  }
  process.send({
    type: 'result',
    job_id: message.job_id,
    result: { kind: message.kind, payload: message.payload || {} },
  });
});
