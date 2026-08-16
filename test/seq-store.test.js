const fs = require('fs');
const os = require('os');
const path = require('path');
const { SeqStore } = require('../src/seq-store');

describe('SeqStore range reservation', () => {
  const testIdentity = 'agent_seq_store_test';
  let tmp;
  let filePath;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-seq-'));
    filePath = path.join(tmp, 'seq.json');
    fs.writeFileSync(path.join(tmp, 'credentials.json'), JSON.stringify({
      agent_im_user_id: testIdentity,
      seq_domain_id: testIdentity,
    }));
    SeqStore.provision(filePath, testIdentity);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function storageError(code, message = code) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function faultingFs({ method, suffix, code }) {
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

  test('persists one high-water mark for a block of outgoing sequences', () => {
    const trackedFs = {
      ...fs,
      writeFileSync: jest.fn(fs.writeFileSync.bind(fs)),
    };
    const store = new SeqStore(filePath, { blockSize: 3, fs: trackedFs });

    expect([store.next(), store.next(), store.next()]).toEqual([1, 3, 5]);
    expect(trackedFs.writeFileSync).toHaveBeenCalledTimes(3);
    expect(store.snapshot()).toEqual({
      current: 5,
      reserved_through: 5,
      remaining: 0,
      block_size: 3,
      recovery_error: '',
    });
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).toEqual({
      version: 3,
      agent_id: testIdentity,
      state: 'active',
      high_water: 5,
    });

    expect(store.next()).toBe(7);
    expect(trackedFs.writeFileSync).toHaveBeenCalledTimes(6);
  });

  test('restart skips the unused tail of a reserved block', () => {
    const beforeCrash = new SeqStore(filePath, { blockSize: 4 });
    expect(beforeCrash.next()).toBe(1);
    expect(beforeCrash.snapshot().reserved_through).toBe(7);

    const afterRestart = new SeqStore(filePath, { blockSize: 4 });
    expect(afterRestart.next()).toBe(9);
    expect(afterRestart.snapshot().reserved_through).toBe(15);
  });

  test('reads the legacy seq field and resumes above it on an odd number', () => {
    fs.writeFileSync(filePath, JSON.stringify({ seq: 10 }));
    const store = new SeqStore(filePath, { blockSize: 2 });

    expect(store.next()).toBe(13);
    expect(store.snapshot().reserved_through).toBe(15);
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).toEqual(expect.objectContaining({
      version: 3,
      agent_id: testIdentity,
      high_water: 15,
    }));
  });

  test('recovers from the backup high-water mark when the main file is corrupt', () => {
    const store = new SeqStore(filePath, { blockSize: 4 });
    expect(store.next()).toBe(1);
    fs.writeFileSync(filePath, '{broken json');

    const recovered = new SeqStore(filePath, { blockSize: 4 });
    expect(recovered.next()).toBe(9);
  });

  test('recovers from the guard high-water mark when main and backup are corrupt', () => {
    const store = new SeqStore(filePath, { blockSize: 4 });
    expect(store.next()).toBe(1);
    fs.writeFileSync(filePath, '{broken main');
    fs.writeFileSync(filePath + '.bak', '{broken backup');

    const recovered = new SeqStore(filePath, { blockSize: 4 });
    expect(recovered.next()).toBe(9);
  });

  test('uses the highest valid persisted high-water mark when copies disagree', () => {
    fs.writeFileSync(filePath, JSON.stringify({ version: 2, high_water: 5 }));
    fs.writeFileSync(filePath + '.bak', JSON.stringify({ version: 2, high_water: 15 }));
    fs.writeFileSync(filePath + '.guard', JSON.stringify({ version: 2, high_water: 23 }));

    const recovered = new SeqStore(filePath, { blockSize: 2 });

    expect(recovered.next()).toBe(25);
  });

  test('fails closed when main and backup are repeatedly corrupt at the same clock value', () => {
    const originalNow = Date.now;
    Date.now = () => 1740800000000;
    try {
      fs.writeFileSync(filePath, '{broken main');
      fs.writeFileSync(filePath + '.bak', '{broken backup');
      fs.writeFileSync(filePath + '.guard', '{broken guard');
      expect(() => new SeqStore(filePath, {
        blockSize: 4,
        logger: { warn: jest.fn(), error: jest.fn() },
      })).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));

      fs.writeFileSync(filePath, '{broken main again');
      fs.writeFileSync(filePath + '.bak', '{broken backup again');
      fs.writeFileSync(filePath + '.guard', '{broken guard again');
      expect(() => new SeqStore(filePath, {
        blockSize: 4,
        logger: { warn: jest.fn(), error: jest.fn() },
      })).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));

      fs.rmSync(filePath, { force: true });
      fs.rmSync(filePath + '.bak', { force: true });
      fs.rmSync(filePath + '.guard', { force: true });
      expect(() => new SeqStore(filePath, {
        blockSize: 4,
        logger: { warn: jest.fn(), error: jest.fn() },
      })).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));
    } finally {
      Date.now = originalNow;
    }
  });

  test('does not become a fresh store after missing main and corrupt replicas are deleted', () => {
    const store = new SeqStore(filePath, { blockSize: 4 });
    expect(store.next()).toBe(1);
    fs.rmSync(filePath, { force: true });
    fs.writeFileSync(filePath + '.bak', '{broken backup');
    fs.writeFileSync(filePath + '.guard', '{broken guard');

    expect(() => new SeqStore(filePath, {
      blockSize: 4,
      logger: { warn: jest.fn(), error: jest.fn() },
    })).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));

    fs.rmSync(filePath + '.bak', { force: true });
    fs.rmSync(filePath + '.guard', { force: true });
    fs.rmSync(filePath + '.broken', { force: true });
    fs.rmSync(filePath + '.corrupt', { force: true });

    expect(fs.existsSync(filePath + '.initialized')).toBe(false);
    expect(() => new SeqStore(filePath, {
      blockSize: 4,
      logger: { warn: jest.fn(), error: jest.fn() },
    })).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));
  });

  test('fails closed when main is corrupt and the other replicas are missing', () => {
    fs.writeFileSync(filePath, '{broken main');
    fs.rmSync(filePath + '.bak', { force: true });
    fs.rmSync(filePath + '.guard', { force: true });

    expect(() => new SeqStore(filePath, {
      logger: { warn: jest.fn(), error: jest.fn() },
    })).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));
    expect(fs.existsSync(filePath + '.initialized')).toBe(false);
  });

  test('fails closed when all sequence state is absent without consulting a marker', () => {
    fs.rmSync(filePath, { force: true });
    fs.rmSync(filePath + '.bak', { force: true });
    fs.rmSync(filePath + '.guard', { force: true });
    expect(() => new SeqStore(filePath, {
      logger: { warn: jest.fn(), error: jest.fn() },
    })).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));
    expect(fs.existsSync(filePath)).toBe(false);
  });

  test('corrupt state cannot look fresh on restart when no marker exists', () => {
    fs.writeFileSync(filePath, '{broken main');
    fs.writeFileSync(filePath + '.bak', '{broken backup');
    fs.writeFileSync(filePath + '.guard', '{broken guard');

    expect(() => new SeqStore(filePath, {
      logger: { warn: jest.fn(), error: jest.fn() },
    })).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));
    expect(fs.existsSync(filePath + '.broken')).toBe(true);
    expect(() => new SeqStore(filePath, {
      logger: { warn: jest.fn(), error: jest.fn() },
    })).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));
  });

  test('recovers above a partially persisted reservation without reusing the range', () => {
    let failBackup = true;
    const partialFs = {
      ...fs,
      openSync: jest.fn((target, ...args) => {
        if (failBackup && String(target).endsWith('.bak.tmp')) {
          failBackup = false;
          const error = new Error('backup unavailable');
          error.code = 'EIO';
          throw error;
        }
        return fs.openSync(target, ...args);
      }),
    };
    const interrupted = new SeqStore(filePath, {
      blockSize: 2,
      fs: partialFs,
      logger: { warn: jest.fn(), error: jest.fn() },
    });
    expect(interrupted.snapshot().current).toBe(-1);
    expect(JSON.parse(fs.readFileSync(filePath + '.guard', 'utf8')).high_water).toBe(3);

    const recovered = new SeqStore(filePath, { blockSize: 2 });
    expect(recovered.next()).toBe(5);
  });

  test('does not hand out a sequence when reservation persistence fails', () => {
    const initial = new SeqStore(filePath, { blockSize: 2 });
    expect(initial.next()).toBe(1);
    const failingFs = {
      ...fs,
      writeFileSync: jest.fn(() => { throw new Error('disk unavailable'); }),
    };
    const logger = { warn: jest.fn(), error: jest.fn() };
    const store = new SeqStore(filePath, { blockSize: 2, fs: failingFs, logger });

    expect(() => store.next()).toThrow(expect.objectContaining({
      code: 'SEQ_RESERVATION_FAILED',
    }));
    expect(store.snapshot()).toEqual(expect.objectContaining({
      current: 3,
      reserved_through: 3,
    }));
    expect(logger.error).toHaveBeenCalled();
  });

  test('sequential replica corruption, recovery, reservation, and repeated damage never reuse a sequence', () => {
    const issued = [];
    const first = new SeqStore(filePath, { blockSize: 2 });
    issued.push(first.next());

    fs.writeFileSync(filePath, '{broken main');
    const fromBackup = new SeqStore(filePath, { blockSize: 2 });
    issued.push(fromBackup.next());

    fs.writeFileSync(filePath, '{broken main again');
    fs.writeFileSync(filePath + '.bak', '{broken backup');
    const fromGuard = new SeqStore(filePath, { blockSize: 2 });
    issued.push(fromGuard.next());

    expect(issued).toEqual([1, 5, 9]);
    expect(new Set(issued).size).toBe(issued.length);

    fs.writeFileSync(filePath, '{broken final main');
    fs.writeFileSync(filePath + '.bak', '{broken final backup');
    fs.writeFileSync(filePath + '.guard', '{broken final guard');
    expect(() => new SeqStore(filePath, {
      blockSize: 2,
      logger: { warn: jest.fn(), error: jest.fn() },
    })).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));
  });

  test('deleting all replicas and legacy markers after issuing a sequence cannot create a fresh store', () => {
    const store = new SeqStore(filePath, { blockSize: 2 });
    expect(store.next()).toBe(1);
    for (const suffix of ['', '.bak', '.guard', '.initialized', '.corrupt', '.broken']) {
      fs.rmSync(filePath + suffix, { recursive: true, force: true });
    }

    expect(() => new SeqStore(filePath, {
      blockSize: 2,
      logger: { warn: jest.fn(), error: jest.fn() },
    })).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));
  });

  test('deleting initialized and all replicas still cannot start at one', () => {
    fs.rmSync(filePath, { force: true });
    fs.rmSync(filePath + '.bak', { force: true });
    fs.rmSync(filePath + '.guard', { force: true });
    fs.rmSync(filePath + '.initialized', { force: true });
    expect(() => new SeqStore(filePath, {
      blockSize: 2,
      logger: { warn: jest.fn(), error: jest.fn() },
    })).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));
  });

  test('deleting damaged replicas and every legacy marker still cannot look fresh', () => {
    const store = new SeqStore(filePath, { blockSize: 2 });
    expect(store.next()).toBe(1);
    fs.writeFileSync(filePath, '{broken main');
    fs.writeFileSync(filePath + '.bak', '{broken backup');
    fs.writeFileSync(filePath + '.guard', '{broken guard');
    expect(() => new SeqStore(filePath, {
      blockSize: 2,
      logger: { warn: jest.fn(), error: jest.fn() },
    })).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));

    for (const suffix of ['', '.bak', '.guard', '.initialized', '.corrupt', '.broken']) {
      fs.rmSync(filePath + suffix, { recursive: true, force: true });
    }
    expect(() => new SeqStore(filePath, {
      blockSize: 2,
      logger: { warn: jest.fn(), error: jest.fn() },
    })).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));
  });

  test.each([
    ['guard open EIO', 'guard', 'openSync', 'EIO'],
    ['guard write EACCES', 'guard', 'writeFileSync', 'EACCES'],
    ['guard fsync EIO', 'guard', 'fsyncSync', 'EIO'],
    ['guard rename EACCES', 'guard', 'renameSync', 'EACCES'],
    ['backup open EACCES', 'backup', 'openSync', 'EACCES'],
    ['backup write EIO', 'backup', 'writeFileSync', 'EIO'],
    ['backup fsync EACCES', 'backup', 'fsyncSync', 'EACCES'],
    ['backup rename EIO', 'backup', 'renameSync', 'EIO'],
    ['main open EIO', 'main', 'openSync', 'EIO'],
    ['main write EACCES', 'main', 'writeFileSync', 'EACCES'],
    ['main fsync EIO', 'main', 'fsyncSync', 'EIO'],
    ['main rename EACCES', 'main', 'renameSync', 'EACCES'],
  ])('reservation fault at %s never hands out an unreserved sequence', (_name, target, method, code) => {
    const initial = new SeqStore(filePath, { blockSize: 1 });
    const highestIssued = initial.next();
    const suffixes = {
      guard: method === 'renameSync' ? '.guard' : '.guard.tmp',
      backup: method === 'renameSync' ? '.bak' : '.bak.tmp',
      main: method === 'renameSync' ? path.basename(filePath) : path.basename(filePath) + '.tmp',
    };
    const interrupted = new SeqStore(filePath, {
      blockSize: 1,
      fs: faultingFs({ method, suffix: suffixes[target], code }),
      logger: { warn: jest.fn(), error: jest.fn() },
    });

    expect(interrupted.snapshot()).toEqual(expect.objectContaining({
      current: 1,
      reserved_through: 1,
    }));
    expect(() => interrupted.next()).toThrow(expect.objectContaining({
      code: 'SEQ_RESERVATION_FAILED',
    }));

    const recovered = new SeqStore(filePath, { blockSize: 1 });
    const nextIssued = recovered.next();
    expect(nextIssued).toBeGreaterThan(highestIssued);
    expect(nextIssued % 2).toBe(1);
  });

  test('rename success followed by parent directory fsync failure skips the uncertain reservation', () => {
    const initial = new SeqStore(filePath, { blockSize: 1 });
    expect(initial.next()).toBe(1);
    const fdPaths = new Map();
    let failParentSync = false;
    const parentSyncFailureFs = {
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
        if (String(to).endsWith('.guard')) failParentSync = true;
        return result;
      },
      fsyncSync(fd) {
        if (failParentSync && fdPaths.get(fd) === path.dirname(filePath)) {
          failParentSync = false;
          throw storageError('EIO', 'parent fsync failed after rename');
        }
        return fs.fsyncSync(fd);
      },
    };

    const interrupted = new SeqStore(filePath, {
      blockSize: 1,
      fs: parentSyncFailureFs,
      logger: { warn: jest.fn(), error: jest.fn() },
    });
    expect(interrupted.snapshot()).toEqual(expect.objectContaining({
      current: 1,
      reserved_through: 1,
    }));
    expect(JSON.parse(fs.readFileSync(filePath + '.guard', 'utf8')).high_water).toBe(3);

    const recovered = new SeqStore(filePath, { blockSize: 1 });
    expect(recovered.next()).toBe(5);
  });

  describe('explicit identity-bound provisioning', () => {
    const firstIdentity = 'agent_seq_domain_first';
    const replacementIdentity = 'agent_seq_domain_replacement';

    function provision(identity = firstIdentity, options = {}) {
      return SeqStore.provision(filePath, identity, {
        blockSize: 2,
        ...options,
      });
    }

    function open(identity = firstIdentity, options = {}) {
      return new SeqStore(filePath, {
        blockSize: 2,
        identity,
        logger: { warn: jest.fn(), error: jest.fn() },
        ...options,
      });
    }

    function removeEverySeqArtifact() {
      for (const suffix of [
        '', '.bak', '.guard', '.initialized', '.corrupt', '.broken', '.history',
      ]) {
        fs.rmSync(filePath + suffix, { recursive: true, force: true });
      }
    }

    beforeEach(() => {
      removeEverySeqArtifact();
    });

    test('explicit first provision creates an identity-bound sequence domain starting at one', () => {
      expect(provision()).toEqual(expect.objectContaining({
        identity: firstIdentity,
        status: 'created',
      }));

      const store = open();
      expect(store.next()).toBe(1);
      expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).toEqual(expect.objectContaining({
        agent_id: firstIdentity,
      }));
    });

    test('deleting every replica and marker cannot reinitialize the active identity', () => {
      provision();
      expect(open().next()).toBe(1);
      removeEverySeqArtifact();

      expect(() => open()).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));
    });

    test('missing sequence state with preserved active credentials fails closed', () => {
      const credentialsPath = path.join(tmp, 'credentials.json');
      provision();
      fs.writeFileSync(credentialsPath, JSON.stringify({
        agent_im_user_id: firstIdentity,
        seq_domain_id: firstIdentity,
      }));
      removeEverySeqArtifact();

      expect(() => new SeqStore(filePath, {
        blockSize: 2,
        credentialsFile: credentialsPath,
        logger: { warn: jest.fn(), error: jest.fn() },
      })).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));
    });

    test('deleting the entire sequence directory with preserved active credentials fails closed', () => {
      const credentialsPath = path.join(tmp, 'credentials.json');
      filePath = path.join(tmp, 'sequence-state', 'seq.json');
      provision();
      fs.writeFileSync(credentialsPath, JSON.stringify({
        agent_im_user_id: firstIdentity,
        seq_domain_id: firstIdentity,
      }));
      expect(new SeqStore(filePath, {
        credentialsFile: credentialsPath,
        blockSize: 2,
      }).next()).toBe(1);
      fs.rmSync(path.dirname(filePath), { recursive: true, force: true });

      expect(() => new SeqStore(filePath, {
        credentialsFile: credentialsPath,
        blockSize: 2,
        logger: { warn: jest.fn(), error: jest.fn() },
      })).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));
    });

    test('fixed clock cannot turn three missing-state restarts into a fresh domain', () => {
      provision();
      expect(open().next()).toBe(1);
      removeEverySeqArtifact();
      const originalNow = Date.now;
      Date.now = () => 1740800000000;
      try {
        const errors = Array.from({ length: 3 }, () => {
          try {
            open();
            return 'issued';
          } catch (error) {
            return error.code;
          }
        });
        expect(errors).toEqual([
          'SEQ_STATE_CORRUPT',
          'SEQ_STATE_CORRUPT',
          'SEQ_STATE_CORRUPT',
        ]);
      } finally {
        Date.now = originalNow;
      }
    });

    test('lost state cannot be provisioned again for the same active identity', () => {
      provision();
      expect(open().next()).toBe(1);
      removeEverySeqArtifact();

      expect(() => provision(firstIdentity, {
        activeIdentity: firstIdentity,
      })).toThrow(expect.objectContaining({ code: 'SEQ_PROVISION_IDENTITY_REUSE' }));
      expect(() => open()).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));
    });

    test('a replacement Agent identity may provision a new sequence domain', () => {
      provision();
      expect(open().next()).toBe(1);
      removeEverySeqArtifact();

      expect(provision(replacementIdentity, {
        activeIdentity: firstIdentity,
      })).toEqual(expect.objectContaining({
        identity: replacementIdentity,
        status: 'created',
      }));
      expect(open(replacementIdentity).next()).toBe(1);
      expect(() => open(firstIdentity)).toThrow(expect.objectContaining({
        code: 'SEQ_STATE_CORRUPT',
      }));
    });

    test('explicit provision creates a missing parent directory durably', () => {
      filePath = path.join(tmp, 'missing', 'nested', 'seq.json');

      expect(provision()).toEqual(expect.objectContaining({ status: 'created' }));
      expect(open().next()).toBe(1);
      expect(fs.existsSync(path.dirname(filePath))).toBe(true);
    });

    test.each([
      ...['guard', 'backup', 'main'].flatMap(target => (
        ['EIO', 'EACCES'].flatMap(code => [
          [`${target} open ${code}`, 'openSync', target, code],
          [`${target} write ${code}`, 'writeFileSync', target, code],
          [`${target} file fsync ${code}`, 'fsyncSync', target, code],
          [`${target} rename ${code}`, 'renameSync', target, code],
        ])
      )),
    ])('provision fails closed at %s', (_name, method, target, code) => {
      const suffixes = {
        guard: method === 'renameSync' ? '.guard' : '.guard.tmp',
        backup: method === 'renameSync' ? '.bak' : '.bak.tmp',
        main: method === 'renameSync' ? path.basename(filePath) : path.basename(filePath) + '.tmp',
      };
      expect(() => provision(firstIdentity, {
        fs: faultingFs({ method, suffix: suffixes[target], code }),
      })).toThrow(expect.objectContaining({ code: 'SEQ_PROVISION_FAILED' }));
      expect(() => new SeqStore(filePath, {
        blockSize: 2,
        credentialsFile: path.join(tmp, 'missing-credentials.json'),
        logger: { warn: jest.fn(), error: jest.fn() },
      })).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));
    });

    test.each(['EIO', 'EACCES'])(
      'provision fails closed when parent directory fsync reports %s after rename',
      code => {
        const fdPaths = new Map();
        let renamed = false;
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
            if (String(to).endsWith('.guard')) renamed = true;
            return result;
          },
          fsyncSync(fd) {
            if (renamed && fdPaths.get(fd) === path.dirname(filePath)) {
              renamed = false;
              throw storageError(code, `parent fsync ${code}`);
            }
            return fs.fsyncSync(fd);
          },
        };

        expect(() => provision(firstIdentity, { fs: failingFs })).toThrow(
          expect.objectContaining({ code: 'SEQ_PROVISION_FAILED' })
        );
        expect(() => new SeqStore(filePath, {
          blockSize: 2,
          credentialsFile: path.join(tmp, 'missing-credentials.json'),
          logger: { warn: jest.fn(), error: jest.fn() },
        })).toThrow(expect.objectContaining({ code: 'SEQ_STATE_CORRUPT' }));
      }
    );
  });
});
