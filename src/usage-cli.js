#!/usr/bin/env node
const fs = require('fs');
const { getUsageStore, hash } = require('./usage-store');
const { UsageRun } = require('./usage-collector');
const { backfillFile } = require('./usage-backfill');

async function main(argv = process.argv.slice(2)) {
  const [command, ...args] = argv;
  if (command === 'subscriptions') {
    let runtime;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--json') continue; // All usage commands emit JSON.
      if (args[i] !== '--runtime' || runtime !== undefined || !args[i + 1] || args[i + 1].startsWith('-')) {
        throw new Error('USAGE_SUBSCRIPTIONS_ARGUMENTS_INVALID');
      }
      runtime = args[++i];
    }
    return require('./subscription-probe').probeSubscriptions(runtime);
  }
  const store = getUsageStore();
  const option = name => { const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1]; };
  if (command === 'health') return store.health();
  if (command === 'backfill') {
    const file = option('--file');
    const cwd = option('--cwd');
    if (!file || !cwd) throw new Error('USAGE_BACKFILL_ARGUMENTS_REQUIRED');
    const run = new UsageRun(store, { historical: true, runtime: 'claude_code', cwd: fs.realpathSync(cwd), owner: option('--owner-id') });
    return { version: 1, ...await backfillFile(run, file, { offset: Number(option('--offset') || 0) }), health: store.health() };
  }
  if (command === 'sync') return store.sync({ version: 1, cursor: option('--cursor') || null, limit: Number(option('--limit') || 20) },
    option('--owner-id') ? { owner: hash(option('--owner-id')) } : {});
  throw new Error('USAGE_COMMAND_REQUIRED: subscriptions [--runtime ID] [--json] | health | backfill --file FILE --cwd DIR [--offset N] [--owner-id ID] | sync [--cursor CURSOR]');
}
if (require.main === module) main().then(value => console.log(JSON.stringify(value, null, 2))).catch(error => {
  console.error(error.code?.startsWith('USAGE_') ? error.code : error.message?.startsWith('USAGE_') ? error.message : 'USAGE_COMMAND_FAILED');
  process.exitCode = 1;
});
module.exports = { main };
