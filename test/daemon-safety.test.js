const fs = require('fs');
const path = require('path');

describe('daemon safety', () => {
  test('start/restart must not clear credentials automatically when cloud validation fails', () => {
    const source = fs.readFileSync(path.join(__dirname, '../src/daemon.js'), 'utf-8');
    const startBlock = source.slice(source.indexOf('function cmdStart()'), source.indexOf('function cmdStop()'));

    expect(startBlock).toContain('validateAgentExists');
    expect(startBlock).not.toContain('clearLocalState');
    expect(startBlock).toContain('Local credentials were kept for safety');
  });

  test('cli exposes version flags without falling through to usage', () => {
    const source = fs.readFileSync(path.join(__dirname, '../src/daemon.js'), 'utf-8');

    expect(source).toContain('function cmdVersion()');
    expect(source).toContain("case '--version':");
    expect(source).toContain("case '-v':");
    expect(source).toContain("case 'version':");
  });

  test('pair command never falls back to automatic identity replacement', () => {
    const source = fs.readFileSync(path.join(__dirname, '../src/daemon.js'), 'utf-8');
    const pairBlock = source.slice(source.indexOf('function runAddClientPair'), source.indexOf('function cmdPair()'));
    const cmdPairBlock = source.slice(source.indexOf('function cmdPair()'), source.indexOf('function askQuestion()'));

    expect(pairBlock).toContain("callCloudFunction('addClientToAgent'");
    expect(pairBlock).toContain("result.code === 'AGENT_NOT_FOUND'");
    expect(pairBlock).toContain('chatcc reset --yes');
    expect(pairBlock).not.toContain('runPairingStateMachine');
    expect(pairBlock).not.toContain('runProvisionTransaction');
    expect(cmdPairBlock).not.toContain('fallbackToSetupOnMissingAgent');
  });

  test('pair hot-loads a running Agent without restarting active runtime tasks', () => {
    const daemonSource = fs.readFileSync(path.join(__dirname, '../src/daemon.js'), 'utf-8');
    const indexSource = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf-8');
    const activation = daemonSource.slice(
      daemonSource.indexOf('function activateAgentAfterPair()'),
      daemonSource.indexOf('function requestPairingReload()')
    );
    const reconnect = indexSource.slice(
      indexSource.indexOf('onNetworkStateChange: connected =>'),
      indexSource.indexOf('onUserSigExpired:')
    );
    const hotReload = indexSource.slice(
      indexSource.indexOf('pairingReloadTimer = setInterval'),
      indexSource.indexOf('workspacePtyManager = new WorkspacePtyManager')
    );

    expect(activation).toContain('requestPairingReload()');
    expect(activation).not.toContain('cmdRestart()');
    expect(activation).not.toContain('process.kill');
    expect(activation).toContain('can use the standard connection immediately; text encryption negotiates separately');
    expect(activation).not.toContain('wait in memory until encryption verification completes');
    expect(reconnect).toContain('resumeE2EEHandshakes([...pairedClientIDs])');
    expect(hotReload).toContain('readPairedClients()');
    expect(hotReload).toContain('resumeE2EEHandshakes([...pairedClientIDs])');
    expect(hotReload).toContain('fs.unlinkSync(PAIRING_RELOAD_FILE)');
  });

  test('pairing mutations are fenced until the running daemon advertises the new lock protocol', () => {
    const daemonSource = fs.readFileSync(path.join(__dirname, '../src/daemon.js'), 'utf-8');
    const indexSource = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf-8');
    const pair = daemonSource.slice(
      daemonSource.indexOf('function cmdPair()'),
      daemonSource.indexOf('function askQuestion(')
    );
    const unpair = daemonSource.slice(
      daemonSource.indexOf('async function cmdUnpair()'),
      daemonSource.indexOf('function cmdCode()')
    );
    const main = indexSource.slice(
      indexSource.indexOf('async function main()'),
      indexSource.indexOf('const MAX_SESSIONS')
    );

    expect(pair.indexOf('assertRunningDaemonLockProtocol()'))
      .toBeLessThan(pair.indexOf('assertActiveSequenceState()'));
    expect(unpair.indexOf('assertRunningDaemonLockProtocol()'))
      .toBeLessThan(unpair.indexOf("callCloudFunction('agentUnpairClient'"));
    expect(main.indexOf('publishDaemonProtocol(CHATCC_DIR)'))
      .toBeLessThan(main.indexOf('eventLoopMonitor'));
    expect(daemonSource).toContain('assertDaemonLockProtocol');
  });

  test('primary usage exposes service command and not add-client', () => {
    const source = fs.readFileSync(path.join(__dirname, '../src/daemon.js'), 'utf-8');
    const usageBlock = source.slice(source.indexOf('const USAGE = ['), source.indexOf("].join('\\n')"));

    expect(usageBlock).toContain('service <command>');
    expect(usageBlock).toContain('sessions');
    expect(usageBlock).toContain('runtimes');
    expect(usageBlock).toContain('acp probe kimi');
    expect(usageBlock).toContain('env');
    expect(usageBlock).toContain('logs');
    expect(usageBlock).toContain('support-bundle');
    expect(usageBlock).not.toContain('add-client');
    expect(source).toContain("case 'service': cmdService(); break;");
    expect(source).toContain("case 'sessions': cmdSessions(); break;");
    expect(source).toContain("case 'runtimes': cmdRuntimes(); break;");
    expect(source).toContain("case 'acp': cmdAcp(); break;");
    expect(source).toContain("case 'env': cmdEnv(); break;");
    expect(source).toContain("case 'logs': cmdLogs(); break;");
    expect(source).toContain("case 'support-bundle': cmdSupportBundle(); break;");
    expect(source).toContain('Error: `chatcc add-client` has been removed. Use `chatcc pair`.');
  });

  test('reset requires explicit confirmation and supports dry-run', () => {
    const source = fs.readFileSync(path.join(__dirname, '../src/daemon.js'), 'utf-8');
    const targetsBlock = source.slice(source.indexOf('function resetTargets()'), source.indexOf('async function cmdReset()'));
    const resetBlock = source.slice(source.indexOf('async function cmdReset()'), source.indexOf('function cmdDoctor()'));

    expect(resetBlock).toContain("args.includes('--dry-run')");
    expect(resetBlock).toContain("args.includes('--yes')");
    expect(resetBlock).toContain('Type RESET to continue');
    expect(resetBlock).toContain('Dry run only. No files were deleted');
    expect(resetBlock.indexOf('Type RESET to continue')).toBeLessThan(resetBlock.indexOf('Stopping running agent'));
    expect(resetBlock.indexOf('Type RESET to continue')).toBeLessThan(resetBlock.indexOf('fs.rmSync'));
    expect(resetBlock).toContain('CCLink Agent reset failed. These paths were not deleted:');
    expect(resetBlock).toContain('process.exitCode = 1');
    expect(resetBlock.indexOf('failures.length > 0')).toBeLessThan(resetBlock.indexOf('reset complete'));
    expect(targetsBlock).toContain("'seq.json.guard'");
    expect(targetsBlock).toContain("'pair-provision-staging'");
    expect(targetsBlock).toContain("'e2ee-keys.json'");
    expect(targetsBlock).toContain("'e2ee-security.json'");
  });
});
