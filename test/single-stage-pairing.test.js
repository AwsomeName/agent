const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  pairWithSetupCode,
  provisionCredentials,
} = require('../src/config');
const { SeqStore } = require('../src/seq-store');

describe('single-stage Setup Code pairing', () => {
  let tmp;
  let credentialsFile;
  let seqFilePath;
  let pendingFile;
  let stagingDir;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-single-pair-'));
    credentialsFile = path.join(tmp, 'credentials.json');
    seqFilePath = path.join(tmp, 'seq.json');
    pendingFile = path.join(tmp, 'pair-provision.json');
    stagingDir = path.join(tmp, 'pair-provision-staging');
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function cloudSuccess() {
    return {
      code: 'OK',
      data: {
        agent_im_user_id: 'agent_single_stage',
        agent_im_user_sig: 'sig-single-stage',
        sdk_app_id: 1234567890,
        paired_client_id: 'client_single_stage',
        paired_client_info: {
          client_id: 'client_single_stage',
          platform: 'ios',
        },
        renew_token: 'renew-single-stage',
        expires_at: '2099-01-01T00:00:00.000Z',
      },
    };
  }

  test('fresh pairing uses validateSetupCode once without provision transaction collections', async () => {
    fs.writeFileSync(pendingFile, JSON.stringify({ stale: true }));
    fs.mkdirSync(stagingDir);
    fs.writeFileSync(path.join(stagingDir, 'stale-secret'), 'secret');
    const callCloudFunction = jest.fn().mockResolvedValue(cloudSuccess());
    const addPairedClient = jest.fn();

    const result = await pairWithSetupCode({
      setupCode: 'CC-SINGLE001',
      tcbEnv: 'test-env',
      agentHostname: 'fresh-host',
      agentOS: 'Linux',
    }, {
      callCloudFunction,
      addPairedClient,
      provisionCredentials: (data, options) => provisionCredentials(data, {
        ...options,
        credentialsFile,
        seqFilePath,
        blockSize: 2,
      }),
    }, {
      provisionOptions: { credentialsFile, seqFilePath },
      legacyProvisionOptions: { pendingFile, stagingDir },
      e2eeKeysFile: path.join(tmp, 'e2ee-keys.json'),
    });

    expect(result).toMatchObject({
      mode: 'setup',
      agentUserID: 'agent_single_stage',
      pairedClientID: 'client_single_stage',
    });
    expect(callCloudFunction).toHaveBeenCalledTimes(1);
    expect(callCloudFunction).toHaveBeenCalledWith('validateSetupCode', {
      setup_code: 'CC-SINGLE001',
      agent_hostname: 'fresh-host',
      agent_os: 'Linux',
      seq_identity_mode: 'fresh',
    }, 'test-env');
    expect(JSON.stringify(callCloudFunction.mock.calls)).not.toContain('provision_transaction_id');
    expect(JSON.stringify(callCloudFunction.mock.calls)).not.toContain('previous_agent_im_user_id');
    expect(addPairedClient).toHaveBeenCalledWith(
      'client_single_stage',
      'owner',
      expect.objectContaining({ platform: 'ios' })
    );
    expect(JSON.parse(fs.readFileSync(credentialsFile, 'utf8'))).toMatchObject({
      agent_im_user_id: 'agent_single_stage',
      seq_domain_id: 'agent_single_stage',
    });
    expect(new SeqStore(seqFilePath, { credentialsFile, blockSize: 2 }).next()).toBe(1);
    expect(fs.existsSync(pendingFile)).toBe(false);
    expect(fs.existsSync(stagingDir)).toBe(false);
  });

  test('cloud rejection writes no local identity or sequence state', async () => {
    await expect(pairWithSetupCode({
      setupCode: 'CC-EXPIRED001',
      tcbEnv: 'test-env',
      agentHostname: 'fresh-host',
    }, {
      callCloudFunction: jest.fn().mockResolvedValue({
        code: 'CODE_EXPIRED',
        message: 'Setup Code expired',
      }),
      addPairedClient: jest.fn(),
      provisionCredentials: (data, options) => provisionCredentials(data, {
        ...options,
        credentialsFile,
        seqFilePath,
      }),
    }, { provisionOptions: { credentialsFile, seqFilePath } })).rejects.toMatchObject({ code: 'CODE_EXPIRED' });

    expect(fs.existsSync(credentialsFile)).toBe(false);
    expect(fs.existsSync(seqFilePath)).toBe(false);
  });

  test('local credential failure never reports pairing success or remembers the client', async () => {
    const addPairedClient = jest.fn();
    const storageError = Object.assign(new Error('credential disk EIO'), { code: 'EIO' });

    await expect(pairWithSetupCode({
      setupCode: 'CC-DISKFAIL1',
      tcbEnv: 'test-env',
      agentHostname: 'fresh-host',
    }, {
      callCloudFunction: jest.fn().mockResolvedValue(cloudSuccess()),
      addPairedClient,
      provisionCredentials: jest.fn(() => { throw storageError; }),
    }, { provisionOptions: { credentialsFile, seqFilePath } })).rejects.toMatchObject({
      code: 'PAIR_LOCAL_COMMIT_FAILED',
      cloudCommitted: true,
      cause: storageError,
      message: expect.stringContaining('Local error code: EIO'),
    });

    expect(addPairedClient).not.toHaveBeenCalled();
  });

  test('cloud success remains paired when optional E2EE key commit fails', async () => {
    const { E2EEKeyStore } = require('../src/e2ee-key-store');
    const keyFile = path.join(tmp, 'e2ee-keys.json');
    const store = new E2EEKeyStore(keyFile);
    jest.spyOn(store, '_write').mockImplementation(() => {
      throw Object.assign(new Error('key disk full'), { code: 'ENOSPC' });
    });
    const addPairedClient = jest.fn();

    await expect(pairWithSetupCode({
      setupCode: 'CC-KEYFAIL01',
      tcbEnv: 'test-env',
      agentHostname: 'fresh-host',
    }, {
      callCloudFunction: jest.fn().mockResolvedValue(cloudSuccess()),
      addPairedClient,
      provisionCredentials: (data, options) => provisionCredentials(data, {
        ...options,
        credentialsFile,
        seqFilePath,
      }),
      stageE2EEPairing: (clientID, setupCode) => store.stagePairing(clientID, setupCode),
    }, { provisionOptions: { credentialsFile, seqFilePath } })).resolves.toMatchObject({
      mode: 'setup',
      pairedClientID: 'client_single_stage',
    });

    expect(addPairedClient).toHaveBeenCalledWith(
      'client_single_stage',
      'owner',
      expect.objectContaining({ platform: 'ios' })
    );
    const restarted = new E2EEKeyStore(keyFile);
    expect(restarted.stateFor('client_single_stage')).toBe('legacy');
  });

  test('existing identity cannot be silently replaced by a new Setup Code result', async () => {
    provisionCredentials({
      ...cloudSuccess().data,
      tcb_env: 'test-env',
    }, { credentialsFile, seqFilePath });

    const replacement = cloudSuccess();
    replacement.data.agent_im_user_id = 'agent_replacement_forbidden';

    const callCloudFunction = jest.fn().mockResolvedValue(replacement);
    await expect(pairWithSetupCode({
      setupCode: 'CC-REPLACE01',
      tcbEnv: 'test-env',
      agentHostname: 'fresh-host',
    }, {
      callCloudFunction,
      addPairedClient: jest.fn(),
      provisionCredentials: (data, options) => provisionCredentials(data, {
        ...options,
        credentialsFile,
        seqFilePath,
      }),
    }, { provisionOptions: { credentialsFile, seqFilePath } }))
      .rejects.toMatchObject({ code: 'AGENT_IDENTITY_REPAIR_REQUIRED' });

    expect(callCloudFunction).not.toHaveBeenCalled();

    expect(JSON.parse(fs.readFileSync(credentialsFile, 'utf8')).agent_im_user_id)
      .toBe('agent_single_stage');
  });

  test.each([
    ['expired credentials without sequence state', 'credentials.json', JSON.stringify({
      agent_im_user_id: 'agent_old_laptop',
      expires_at: '2000-01-01T00:00:00.000Z',
    }), 'AGENT_IDENTITY_REPAIR_REQUIRED'],
    ['unreadable credentials', 'credentials.json', '{broken', 'AGENT_IDENTITY_STATE_CORRUPT'],
    ['orphaned client cache', 'paired-clients.json', '{"clients":[]}', 'AGENT_IDENTITY_STATE_CORRUPT'],
  ])('%s is rejected before consuming a Setup Code', async (_label, name, content, code) => {
    const stateFile = path.join(tmp, name);
    fs.writeFileSync(stateFile, content);
    const callCloudFunction = jest.fn().mockResolvedValue(cloudSuccess());
    const addPairedClient = jest.fn();

    await expect(pairWithSetupCode({
      setupCode: 'CC-PREFLIGHT01',
      tcbEnv: 'test-env',
    }, { callCloudFunction, addPairedClient }, {
      provisionOptions: { credentialsFile, seqFilePath },
    })).rejects.toMatchObject({ code });

    expect(callCloudFunction).not.toHaveBeenCalled();
    expect(addPairedClient).not.toHaveBeenCalled();
    expect(fs.readFileSync(stateFile, 'utf8')).toBe(content);
    expect(fs.existsSync(seqFilePath)).toBe(false);
  });

});
