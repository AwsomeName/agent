const { cleanupSessionsForClients } = require('../src/session-lifecycle');

function createStore(records) {
  const current = { ...records };
  return {
    getAll: jest.fn(() => ({ ...current })),
    delete: jest.fn(async (sessionID) => {
      delete current[sessionID];
      return true;
    }),
    snapshot: () => ({ ...current }),
  };
}

describe('cleanupSessionsForClients', () => {
  test('preserves sessions when their workspace is temporarily unavailable', async () => {
    const sessions = createStore({
      'session-network-volume': {
        clientID: 'owner',
        workspacePath: '/Volumes/offline/project',
      },
    });

    await expect(cleanupSessionsForClients({
      sessions,
      sessionsWithTitles: new Map(),
      workspacePtyManager: null,
      validClientIDs: new Set(['owner']),
      mode: 'exclude',
    })).resolves.toBe(true);

    expect(sessions.delete).not.toHaveBeenCalled();
    expect(sessions.snapshot()).toHaveProperty('session-network-volume');
  });

  test('removes only sessions owned by a canonically revoked client', async () => {
    const sessions = createStore({
      victim: { clientID: 'revoked', workspacePath: '/workspace/a', runtime: 'kimi_code' },
      owner: { clientID: 'owner', workspacePath: '/workspace/b', runtime: 'qwen_code' },
    });
    const runtimeBridge = {
      closeSession: jest.fn(async () => true),
    };
    const workspacePtyManager = {
      closeByClient: jest.fn(async () => {}),
      closeBySession: jest.fn(async () => {}),
    };

    await expect(cleanupSessionsForClients({
      sessions,
      sessionsWithTitles: new Map([['victim', 'Victim'], ['owner', 'Owner']]),
      workspacePtyManager,
      runtimeBridge,
      validClientIDs: new Set(['revoked']),
      mode: 'include',
    })).resolves.toBe(true);

    expect(sessions.delete).toHaveBeenCalledTimes(1);
    expect(sessions.delete).toHaveBeenCalledWith('victim');
    expect(runtimeBridge.closeSession).toHaveBeenCalledTimes(1);
    expect(runtimeBridge.closeSession).toHaveBeenCalledWith({
      sessionID: 'victim',
      runtimeID: 'kimi_code',
      from: 'revoked',
      reason: 'client_unpaired',
    });
    expect(sessions.snapshot()).toEqual({
      owner: { clientID: 'owner', workspacePath: '/workspace/b', runtime: 'qwen_code' },
    });
  });

  test('keeps durable session metadata when runtime close fails so cleanup can retry', async () => {
    const sessions = createStore({
      victim: { clientID: 'revoked', workspacePath: '/workspace/a', runtime: 'kimi_code' },
    });
    const titles = new Map([['victim', 'Victim']]);
    const runtimeBridge = {
      closeSession: jest.fn(async () => {
        throw new Error('close failed');
      }),
    };

    await expect(cleanupSessionsForClients({
      sessions,
      sessionsWithTitles: titles,
      runtimeBridge,
      validClientIDs: new Set(['revoked']),
      mode: 'include',
    })).resolves.toBe(false);

    expect(sessions.delete).not.toHaveBeenCalled();
    expect(sessions.snapshot()).toHaveProperty('victim');
    expect(titles.get('victim')).toBe('Victim');
  });
});
