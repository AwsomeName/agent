#!/usr/bin/env node
if (process.argv[2] === 'usage') {
  require('./usage-cli').main(process.argv.slice(3)).then(value => console.log(JSON.stringify(value, null, 2))).catch(error => {
    console.error(error.code?.startsWith('USAGE_') ? error.code : error.message?.startsWith('USAGE_') ? error.message : 'USAGE_COMMAND_FAILED');
    process.exitCode = 1;
  });
} else {
  require('./daemon.js');
}
