const fs = require('fs');
const path = require('path');

const originalRmSync = fs.rmSync.bind(fs);
const rejectedPath = process.env.CHATCC_TEST_RESET_REJECT_PATH
  ? path.resolve(process.env.CHATCC_TEST_RESET_REJECT_PATH)
  : '';

fs.rmSync = function rmSyncWithInjectedFailure(target, options) {
  if (rejectedPath && path.resolve(String(target)) === rejectedPath) {
    const error = new Error('injected reset permission failure');
    error.code = 'EACCES';
    throw error;
  }
  return originalRmSync(target, options);
};
