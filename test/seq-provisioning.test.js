const fs = require('fs');
const os = require('os');
const path = require('path');
const { SeqStore } = require('../src/seq-store');
const { provisionCredentials, assertActiveSequenceState } = require('../src/config');

describe('Agent identity and SeqStore provisioning', () => {
  let tmp;
  let credentialsFile;
  let seqFilePath;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-seq-provision-'));
    credentialsFile = path.join(tmp, 'credentials.json');
    seqFilePath = path.join(tmp, 'seq.json');
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function credentials(identity) {
    return {
      agent_im_user_id: identity,
      agent_im_user_sig: `sig-${identity}`,
      sdk_app_id: 123,
      tcb_env: 'test-env',
      renew_token: `renew-${identity}`,
      expires_at: '2099-01-01T00:00:00.000Z',
    };
  }

  function commit(identity, options = {}) {
    return provisionCredentials(credentials(identity), {
      credentialsFile,
      seqFilePath,
      blockSize: 2,
      ...options,
    });
  }

  function storageError(code, message = code) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function credentialFaultFs({ method, suffix, code }) {
    const fdPaths = new Map();
    const pathFor = target => (
      typeof target === 'number' ? fdPaths.get(target) || '' : String(target)
    );
    const shouldFail = target => pathFor(target).endsWith(suffix);
    return {
      ...fs,
      openSync(target, ...args) {
        if (method === 'openSync' && shouldFail(target)) throw storageError(code);
        const fd = fs.openSync(target, ...args);
        fdPaths.set(fd, String(target));
        return fd;
      },
      writeFileSync(target, ...args) {
        if (method === 'writeFileSync' && shouldFail(target)) throw storageError(code);
        return fs.writeFileSync(target, ...args);
      },
      fsyncSync(fd) {
        if (method === 'fsyncSync' && shouldFail(fd)) throw storageError(code);
        return fs.fsyncSync(fd);
      },
      closeSync(fd) {
        try {
          return fs.closeSync(fd);
        } finally {
          fdPaths.delete(fd);
        }
      },
      renameSync(from, to) {
        if (method === 'renameSync' && shouldFail(to)) throw storageError(code);
        return fs.renameSync(from, to);
      },
    };
  }

  test('explicit setup commits an identity-bound sequence domain before credentials', () => {
    expect(commit('agent-first')).toEqual(expect.objectContaining({
      identity: 'agent-first',
      seq_status: 'created',
    }));

    expect(JSON.parse(fs.readFileSync(credentialsFile, 'utf8'))).toEqual(expect.objectContaining({
      agent_im_user_id: 'agent-first',
      seq_domain_id: 'agent-first',
    }));
    expect(new SeqStore(seqFilePath, { credentialsFile, blockSize: 2 }).next()).toBe(1);
  });

  test('explicit setup creates missing credential and sequence parent directories', () => {
    credentialsFile = path.join(tmp, 'missing', 'nested', 'credentials.json');
    seqFilePath = path.join(tmp, 'missing', 'nested', 'seq.json');

    expect(commit('agent-first')).toEqual(expect.objectContaining({ seq_status: 'created' }));
    expect(new SeqStore(seqFilePath, { credentialsFile, blockSize: 2 }).next()).toBe(1);
  });

  test('unreadable existing credentials cannot authorize a fresh sequence domain', () => {
    fs.writeFileSync(credentialsFile, '{broken credentials');

    expect(() => commit('agent-first')).toThrow(expect.objectContaining({
      code: 'AGENT_IDENTITY_STATE_CORRUPT',
    }));
    expect(fs.existsSync(seqFilePath)).toBe(false);
  });

  test.each(['paired-clients.json', 'paired-client.json', 'sessions.json'])(
    'existing %s without credentials cannot authorize a fresh sequence domain',
    evidenceFile => {
      fs.writeFileSync(path.join(tmp, evidenceFile), '{}');

      expect(() => commit('agent-first')).toThrow(expect.objectContaining({
        code: 'AGENT_IDENTITY_STATE_CORRUPT',
      }));
      expect(fs.existsSync(seqFilePath)).toBe(false);
    }
  );

  test('active identity with deleted sequence state cannot provision the same identity again', () => {
    commit('agent-first');
    for (const suffix of ['', '.bak', '.guard', '.history', '.initialized', '.corrupt', '.broken']) {
      fs.rmSync(seqFilePath + suffix, { recursive: true, force: true });
    }

    expect(() => commit('agent-first')).toThrow(expect.objectContaining({
      code: 'SEQ_PROVISION_IDENTITY_REUSE',
    }));
    expect(() => new SeqStore(seqFilePath, {
      credentialsFile,
      blockSize: 2,
      logger: { warn: jest.fn(), error: jest.fn() },
    })).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));
  });

  test('first setup has no active sequence state to repair', () => {
    expect(assertActiveSequenceState({ credentialsFile, seqFilePath })).toBe(true);
  });

  test('healthy existing sequence state permits add-client pairing', () => {
    commit('agent-first');

    expect(assertActiveSequenceState({ credentialsFile, seqFilePath })).toBe(true);
  });

  test('lost sequence state requires explicit reset instead of automatic identity replacement', () => {
    commit('agent-first');
    for (const suffix of ['', '.bak', '.guard']) {
      fs.rmSync(seqFilePath + suffix, { force: true });
    }

    expect(() => assertActiveSequenceState({ credentialsFile, seqFilePath })).toThrow(
      expect.objectContaining({ code: 'AGENT_IDENTITY_REPAIR_REQUIRED' })
    );
  });

  test.each([
    ['credential open EACCES', 'openSync', 'credentials.json.tmp', 'EACCES'],
    ['credential write EIO', 'writeFileSync', 'credentials.json.tmp', 'EIO'],
    ['credential fsync EACCES', 'fsyncSync', 'credentials.json.tmp', 'EACCES'],
    ['credential rename EIO', 'renameSync', 'credentials.json', 'EIO'],
  ])('%s leaves the new sequence domain fail-closed until setup is retried', (
    _name,
    method,
    suffix,
    code
  ) => {
    expect(() => commit('agent-first', {
      fs: credentialFaultFs({ method, suffix, code }),
    })).toThrow(expect.objectContaining({ code: 'AGENT_IDENTITY_PROVISION_FAILED' }));

    expect(fs.existsSync(credentialsFile)).toBe(false);
    expect(() => new SeqStore(seqFilePath, {
      credentialsFile,
      blockSize: 2,
      logger: { warn: jest.fn(), error: jest.fn() },
    })).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));

    expect(commit('agent-first')).toEqual(expect.objectContaining({ seq_status: 'existing' }));
    expect(new SeqStore(seqFilePath, { credentialsFile, blockSize: 2 }).next()).toBe(1);
  });

  test('credential provisioning refuses automatic identity replacement', () => {
    commit('agent-old');
    expect(new SeqStore(seqFilePath, { credentialsFile, blockSize: 2 }).next()).toBe(1);

    expect(() => commit('agent-new', {
      fs: credentialFaultFs({
        method: 'renameSync',
        suffix: 'credentials.json',
        code: 'EIO',
      }),
    })).toThrow(expect.objectContaining({ code: 'AGENT_IDENTITY_REPAIR_REQUIRED' }));

    expect(JSON.parse(fs.readFileSync(credentialsFile, 'utf8')).agent_im_user_id).toBe('agent-old');
    expect(new SeqStore(seqFilePath, { credentialsFile, blockSize: 2 }).next()).toBe(5);
  });

  test.each(['EIO', 'EACCES'])(
    'credential rename followed by parent directory fsync %s never permits sequence reuse',
    code => {
      const fdPaths = new Map();
      let credentialsRenamed = false;
      const failingFs = {
        ...fs,
        openSync(target, ...args) {
          const fd = fs.openSync(target, ...args);
          fdPaths.set(fd, String(target));
          return fd;
        },
        closeSync(fd) {
          try {
            return fs.closeSync(fd);
          } finally {
            fdPaths.delete(fd);
          }
        },
        renameSync(from, to) {
          const result = fs.renameSync(from, to);
          if (String(to) === credentialsFile) credentialsRenamed = true;
          return result;
        },
        fsyncSync(fd) {
          if (credentialsRenamed && fdPaths.get(fd) === path.dirname(credentialsFile)) {
            credentialsRenamed = false;
            throw storageError(code, `credential parent fsync ${code}`);
          }
          return fs.fsyncSync(fd);
        },
      };

      expect(() => commit('agent-first', { fs: failingFs })).toThrow(
        expect.objectContaining({ code: 'AGENT_IDENTITY_PROVISION_FAILED' })
      );
      expect(new SeqStore(seqFilePath, { credentialsFile, blockSize: 2 }).next()).toBe(1);
      expect(new SeqStore(seqFilePath, { credentialsFile, blockSize: 2 }).next()).toBe(5);
    }
  );
});
