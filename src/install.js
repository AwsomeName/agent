const { compileFileAtomicHelper } = require('./native/build-file-atomic');

function safeReason(value, fallback) {
  const reason = String(value || fallback || 'unknown');
  return /^[A-Za-z0-9_:-]{1,120}$/.test(reason)
    ? reason
    : String(fallback || 'unknown');
}

async function runInstall(options = {}) {
  const compileAtomicHelper = options.compileFileAtomicHelper
    || options.compileMacOSAtomicHelper
    || compileFileAtomicHelper;
  const stderr = options.stderr || process.stderr;
  let nativeHelper;
  try {
    nativeHelper = await compileAtomicHelper();
  } catch (error) {
    nativeHelper = {
      built: false,
      reason: safeReason(error?.code, 'native_helper_build_failed').toLowerCase(),
    };
  }
  if (!nativeHelper.built) {
    stderr.write(
      `[chatcc] Native file mutation helper unavailable: ${nativeHelper.reason}\n`
    );
  }
  return { nativeHelper };
}

if (require.main === module) {
  runInstall().catch(error => {
    process.stderr.write(`[chatcc] Installation prerequisite failed: ${error.message}\n`);
    process.exit(1);
  });
}

module.exports = {
  runInstall,
};
