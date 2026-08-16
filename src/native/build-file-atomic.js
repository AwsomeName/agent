const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', code => {
      if (code === 0) resolve();
      else {
        const error = new Error(stderr.trim() || `Compiler exited with status ${code}`);
        error.code = 'NATIVE_HELPER_BUILD_FAILED';
        reject(error);
      }
    });
  });
}

async function compileFileAtomicHelper(options = {}) {
  const platform = options.platform || process.platform;
  if (!['darwin', 'linux'].includes(platform)) {
    return {
      built: false,
      reason: `native_no_replace_not_verified_for_${platform}`,
    };
  }
  const sourcePath = options.sourcePath || path.join(__dirname, 'chatcc-file-atomic.c');
  const outputPath = options.outputPath
    || path.join(__dirname, 'bin', 'chatcc-file-atomic');
  const compiler = options.compiler || 'cc';
  const temporaryPath = `${outputPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await fs.promises.mkdir(path.dirname(outputPath), { recursive: true });
    const compilerArgs = [
      '-std=c11',
      '-O2',
      '-Wall',
      '-Wextra',
      '-Werror',
    ];
    if (platform === 'darwin') {
      compilerArgs.push('-mmacosx-version-min=10.12');
    }
    compilerArgs.push(
      sourcePath,
      '-o',
      temporaryPath,
    );
    await run(compiler, compilerArgs);
    await fs.promises.chmod(temporaryPath, 0o755);
    await fs.promises.rename(temporaryPath, outputPath);
    return { built: true, outputPath };
  } catch (error) {
    try {
      await fs.promises.rm(temporaryPath, { force: true });
    } catch {
      // Optional helper cleanup must never turn installation into a hard failure.
    }
    if (options.required === true) throw error;
    return {
      built: false,
      reason: String(error.code || 'native_helper_build_failed').toLowerCase(),
    };
  }
}

async function main() {
  const result = await compileFileAtomicHelper();
  if (!result.built) {
    process.stderr.write(
      `[chatcc] Native file mutation helper unavailable: ${result.reason}\n`
    );
  }
}

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`[chatcc] Native file mutation helper build failed: ${error.message}\n`);
    process.exit(0);
  });
}

module.exports = {
  compileFileAtomicHelper,
  // Kept for callers compiled against the M1 module API.
  compileMacOSAtomicHelper: compileFileAtomicHelper,
};
