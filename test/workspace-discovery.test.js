const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  collectWorkspaces,
  handleWorkspaceListRequest,
  workspaceID,
  workspaceListPage,
} = require('../src/workspace-discovery');

describe('Agent workspace discovery', () => {
  let home;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-workspaces-'));
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  test('returns used and explicitly configured workspaces without treating home children as projects', () => {
    const recent = path.join(home, 'recent-project');
    const configured = path.join(home, 'configured-project');
    const randomHomeChild = path.join(home, 'Downloads');
    fs.mkdirSync(recent);
    fs.mkdirSync(configured);
    fs.mkdirSync(randomHomeChild);

    const workspaces = collectWorkspaces({
      homeDir: home,
      sessions: {
        getAll: () => ({
          'session-1': { workspacePath: recent, createdAt: 10, lastActiveAt: 200 },
          'session-2': { workspacePath: recent, createdAt: 20, lastActiveAt: 300 },
        }),
      },
      configuredWorkspaces: [
        { path: configured, name: 'Pinned Project' },
        { path: path.join(home, 'missing-project'), name: 'Missing Project' },
        { path: '/etc', name: 'Outside Home' },
      ],
    });

    expect(workspaces).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: workspaceID(recent),
        name: 'recent-project',
        path: recent,
        kind: 'recent',
        lastUsedAt: 300,
        exists: true,
        sources: ['recent'],
      }),
      expect.objectContaining({
        id: workspaceID(configured),
        name: 'Pinned Project',
        path: configured,
        kind: 'configured',
        lastUsedAt: null,
        exists: true,
        sources: ['configured'],
      }),
      expect.objectContaining({
        path: path.join(home, 'missing-project'),
        kind: 'configured',
        exists: false,
      }),
    ]));
    expect(workspaces.some(workspace => workspace.path === randomHomeChild)).toBe(false);
    expect(workspaces).toContainEqual(expect.objectContaining({
      path: '/etc',
      kind: 'configured',
      exists: true,
    }));
  });

  test('merges configured and recent sources by stable path id', () => {
    const project = path.join(home, 'project');
    fs.mkdirSync(project);
    const workspaces = collectWorkspaces({
      homeDir: home,
      sessions: { getAll: () => ({ one: { workspacePath: project, lastActiveAt: 500 } }) },
      configuredWorkspaces: [{ path: project, name: 'My Project' }],
    });

    expect(workspaces).toEqual([expect.objectContaining({
      id: workspaceID(project),
      name: 'My Project',
      kind: 'configured',
      lastUsedAt: 500,
      sources: ['configured', 'recent'],
    })]);
  });

  test('reads explicit workspaces.json and paginates responses', () => {
    const stateDir = path.join(home, '.chatcc');
    fs.mkdirSync(stateDir);
    const paths = ['a', 'b', 'c'].map(name => path.join(home, name));
    for (const workspacePath of paths) fs.mkdirSync(workspacePath);
    fs.writeFileSync(path.join(stateDir, 'workspaces.json'), JSON.stringify({ workspaces: paths }));

    const workspaces = collectWorkspaces({ homeDir: home, stateDir, sessions: {} });
    const page = workspaceListPage(workspaces, { limit: 2, cursor: '0' });
    expect(workspaces).toHaveLength(3);
    expect(page.workspaces).toHaveLength(2);
    expect(page.total).toBe(3);
    expect(page.next_cursor).toBe('2');
    expect(workspaceListPage(workspaces, { limit: 2, cursor: page.next_cursor })).toEqual(expect.objectContaining({
      workspaces: [expect.objectContaining({ path: paths[2] })],
      next_cursor: null,
    }));
  });

  test('paginates by IM byte budget when configured paths are long', () => {
    const workspaces = Array.from({ length: 50 }, (_, index) => ({
      id: `ws-${index}`,
      name: `project-${index}`,
      path: `/srv/${String(index).padStart(2, '0')}-${'nested/'.repeat(50)}project`,
      kind: 'configured',
      lastUsedAt: null,
      exists: false,
    }));

    const page = workspaceListPage(workspaces, { limit: 50, cursor: '0' });
    expect(Buffer.byteLength(JSON.stringify(page.workspaces), 'utf8')).toBeLessThanOrEqual(7500);
    expect(page.workspaces.length).toBeGreaterThan(0);
    expect(page.workspaces.length).toBeLessThan(50);
    expect(page.next_cursor).toBe(String(page.workspaces.length));
  });

  test('workspace_list_response carries request, Agent, client, and project records', async () => {
    const project = path.join(home, 'project');
    fs.mkdirSync(project);
    const canonicalProject = fs.realpathSync(project);
    const sendCustomMessage = jest.fn(async () => {});

    await handleWorkspaceListRequest({
      imClient: { sendCustomMessage },
      from: 'studio-client',
      data: { request_id: 'workspace-request', limit: 10 },
      agentID: 'agent-im-id',
      sessions: { getAll: () => ({ one: { workspacePath: project, lastActiveAt: 123 } }) },
      options: { homeDir: home, configuredWorkspaces: [] },
    });

    expect(sendCustomMessage).toHaveBeenCalledWith('studio-client', 'workspace_list_response', expect.objectContaining({
      request_id: 'workspace-request',
      agent_id: 'agent-im-id',
      client_id: 'studio-client',
      version: 1,
      workspaces: [expect.objectContaining({
        id: workspaceID(canonicalProject),
        name: 'project',
        path: canonicalProject,
        kind: 'recent',
        lastUsedAt: 123,
        exists: true,
      })],
    }));
  });

  test('workspace_list_request does not use synchronous filesystem APIs', async () => {
    const stateDir = path.join(home, '.chatcc');
    const project = path.join(home, 'async-project');
    fs.mkdirSync(stateDir);
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(stateDir, 'workspaces.json'), JSON.stringify({ workspaces: [project] }));
    const canonicalProject = fs.realpathSync(project);
    const sendCustomMessage = jest.fn(async () => {});
    const statSync = jest.spyOn(fs, 'statSync').mockImplementation(() => {
      throw new Error('workspace_list must not call statSync');
    });
    const realpathSync = jest.spyOn(fs, 'realpathSync').mockImplementation(() => {
      throw new Error('workspace_list must not call realpathSync');
    });
    const readFileSync = jest.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw new Error('workspace_list must not call readFileSync');
    });

    try {
      await handleWorkspaceListRequest({
        imClient: { sendCustomMessage },
        from: 'studio-client',
        data: { request_id: 'workspace-async' },
        agentID: 'agent-im-id',
        sessions: { getAll: () => ({}) },
        options: { homeDir: home, stateDir, fsPromises: fs.promises },
      });
    } finally {
      statSync.mockRestore();
      realpathSync.mockRestore();
      readFileSync.mockRestore();
    }

    expect(sendCustomMessage).toHaveBeenCalledWith(
      'studio-client',
      'workspace_list_response',
      expect.objectContaining({
        request_id: 'workspace-async',
        workspaces: [expect.objectContaining({
          id: workspaceID(canonicalProject),
          path: canonicalProject,
          exists: true,
        })],
      })
    );
  });
});
