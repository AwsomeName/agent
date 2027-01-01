const {
  runNpmUpdateCheck,
  runNpmUpgrade,
} = require('./npm-maintenance');
const { collectSkillInventory } = require('./skill-inventory');
const { probeSkill } = require('./skill-probe');
const { discoverRuntimeDescriptors } = require('./runtimes');

const handlers = {
  thread_receipts: payload => require('./threads/receipts').transact(payload),
  npm_check_update: runNpmUpdateCheck,
  npm_upgrade: runNpmUpgrade,
  skill_inventory: payload => collectSkillInventory(payload),
  runtime_discovery: payload => discoverRuntimeDescriptors({ includeCodexHost: payload.includeCodexHost }),
  skill_probe: payload => probeSkill({
    skillID: payload.skillID,
    trigger: payload.trigger,
    runtimeMeta: payload.runtimeMeta,
  }),
};

function serializeError(error) {
  return {
    code: error?.code || 'WORKER_JOB_FAILED',
    message: error?.message || String(error || 'Utility worker job failed'),
    stack: error?.stack || '',
  };
}

async function handleJob(message = {}) {
  if (message.type !== 'job' || !message.job_id) return;
  const handler = handlers[message.kind];
  if (!handler) {
    const error = new Error(`Unsupported utility job: ${message.kind || '(missing)'}`);
    error.code = 'WORKER_JOB_UNSUPPORTED';
    throw error;
  }
  return handler(message.payload || {});
}

process.on('message', async (message) => {
  if (message?.type !== 'job' || !message.job_id) return;
  try {
    const result = await handleJob(message);
    process.send?.({ type: 'result', job_id: message.job_id, result });
  } catch (error) {
    process.send?.({ type: 'error', job_id: message.job_id, error: serializeError(error) });
  }
});

process.on('disconnect', () => process.exit(0));

module.exports = { handleJob, serializeError };
