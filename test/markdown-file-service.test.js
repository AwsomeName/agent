const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { FileMutationExecutor } = require('../src/file-mutation-executor');
const { MarkdownFileService } = require('../src/markdown-file-service');
const { workspaceID } = require('../src/workspace-discovery');
const { collectCapabilityProbe, collectServerMeta } = require('../src/server-info');

const AGENT_ID = 'agent-markdown';
const CLIENT_ID = 'app-client';

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

describe('sessionless Markdown file service', () => {
  let home;
  let workspace;
  let sent;
  let service;
  let executor;

  beforeEach(async () => {
    home = await fs.promises.mkdtemp(path.join(process.cwd(), '.chatcc-markdown-home-'));
    workspace = path.join(home, 'project-a');
    await fs.promises.mkdir(workspace);
    sent = [];
    executor = new FileMutationExecutor({
      stateStore: {},
      getSession: async () => null,
      isPairedClient: clientID => clientID === CLIENT_ID,
    });
    service = new MarkdownFileService({
      imClient: {
        async sendCustomMessage(to, ccType, payload) {
          sent.push({ to, ccType, payload });
        },
      },
      agentID: AGENT_ID,
      pairedClientIDs: new Set([CLIENT_ID]),
      executor,
      chunkedSaveAvailable: true,
      homeDir: home,
    });
  });

  afterEach(async () => {
    await fs.promises.rm(home, { recursive: true, force: true });
  });

  function request(type, relativePath = 'README.md') {
    return {
      cc_type: type,
      v: 2,
      min_v: 2,
      request_id: crypto.randomUUID(),
      trace_id: crypto.randomUUID(),
      agent_id: AGENT_ID,
      workspace_id: workspaceID(workspace),
      workspace_path: workspace,
      path: relativePath,
    };
  }

  async function open(relativePath = 'README.md') {
    await service.handle(CLIENT_ID, request('file_markdown_open_v3_request', relativePath));
    return sent.at(-1).payload;
  }

  function saveRequest(opened, content, relativePath = 'README.md') {
    const bytes = Buffer.from(content, 'utf8');
    return {
      ...request('file_markdown_save_v3_request', relativePath),
      mutation_v: 3,
      operation_id: crypto.randomUUID(),
      encoding: 'utf8',
      expected_sha256: opened.content_sha256,
      expected_file_identity: opened.file_identity,
      content_base64: bytes.toString('base64'),
      content_sha256: sha256(bytes),
      total_bytes: bytes.length,
    };
  }

  test('opens and saves an existing Markdown file without a session', async () => {
    await fs.promises.writeFile(path.join(workspace, 'README.md'), '# old\n');

    const opened = await open();
    expect(opened).toMatchObject({
      status: 'opened',
      content_sha256: sha256(Buffer.from('# old\n')),
      total_bytes: 6,
    });
    expect(Buffer.from(opened.content_base64, 'base64').toString('utf8')).toBe('# old\n');

    await service.handle(CLIENT_ID, saveRequest(opened, '# new\n'));
    expect(sent.at(-1).payload).toMatchObject({
      status: 'saved',
      disk_state: 'changed',
      content_sha256: sha256(Buffer.from('# new\n')),
    });
    expect(await fs.promises.readFile(path.join(workspace, 'README.md'), 'utf8')).toBe('# new\n');
  });

  test('reports conflict and preserves an external edit', async () => {
    const target = path.join(workspace, 'README.md');
    await fs.promises.writeFile(target, '# base\n');
    const opened = await open();
    await fs.promises.writeFile(target, '# terminal\n');

    await service.handle(CLIENT_ID, saveRequest(opened, '# ipad\n'));

    expect(sent.at(-1).payload).toMatchObject({
      status: 'conflict',
      code: 'FILE_CONTENT_CONFLICT',
      disk_state: 'unchanged',
    });
    expect(await fs.promises.readFile(target, 'utf8')).toBe('# terminal\n');
  });

  test('rechecks the full file after the temporary file is durable and before rename', async () => {
    const target = path.join(workspace, 'README.md');
    await fs.promises.writeFile(target, '# base\n');
    const opened = await open();
    executor.faultInjector = async (point) => {
      if (point === 'markdown_after_temp_fsync') {
        await fs.promises.writeFile(target, '# terminal late\n');
      }
    };

    await service.handle(CLIENT_ID, saveRequest(opened, '# ipad\n'));

    expect(sent.at(-1).payload).toMatchObject({
      status: 'conflict',
      code: 'FILE_CONTENT_CONFLICT',
      disk_state: 'unchanged',
    });
    expect(await fs.promises.readFile(target, 'utf8')).toBe('# terminal late\n');
  });

  test('classifies a failure after rename as an unknown disk state', async () => {
    const target = path.join(workspace, 'README.md');
    await fs.promises.writeFile(target, '# base\n');
    const opened = await open();
    executor.faultInjector = async (point) => {
      if (point === 'markdown_after_rename') throw new Error('simulated crash boundary');
    };

    await service.handle(CLIENT_ID, saveRequest(opened, '# ipad\n'));

    expect(sent.at(-1).payload).toMatchObject({
      status: 'error',
      code: 'FILE_MUTATION_STATE_UNCERTAIN',
      disk_state: 'unknown',
    });
  });

  test('binds each request to its explicit workspace', async () => {
    const second = path.join(home, 'project-b');
    await fs.promises.mkdir(second);
    await fs.promises.writeFile(path.join(workspace, 'README.md'), 'project a');
    await fs.promises.writeFile(path.join(second, 'README.md'), 'project b');
    const opened = await open();
    const forged = saveRequest(opened, 'wrong project');
    forged.workspace_path = second;

    await service.handle(CLIENT_ID, forged);

    expect(sent.at(-1).payload).toMatchObject({ status: 'error', code: 'FILE_WORKSPACE_DENIED' });
    expect(await fs.promises.readFile(path.join(second, 'README.md'), 'utf8')).toBe('project b');
  });

  test('rejects HOME itself, symlinks, hard links, and files over 4096 bytes', async () => {
    await fs.promises.writeFile(path.join(workspace, 'README.md'), 'safe');
    const homeRequest = request('file_markdown_open_v3_request');
    homeRequest.workspace_path = home;
    homeRequest.workspace_id = workspaceID(home);
    await service.handle(CLIENT_ID, homeRequest);
    expect(sent.at(-1).payload.code).toBe('FILE_WORKSPACE_DENIED');

    await fs.promises.symlink(path.join(workspace, 'README.md'), path.join(workspace, 'link.md'));
    await open('link.md');
    expect(sent.at(-1).payload.code).toBe('FILE_SYMLINK_DENIED');

    await fs.promises.link(path.join(workspace, 'README.md'), path.join(workspace, 'hard.md'));
    await open('README.md');
    expect(sent.at(-1).payload.code).toBe('FILE_HARDLINK_DENIED');

    await fs.promises.writeFile(path.join(workspace, 'large.md'), Buffer.alloc(4097, 97));
    await open('large.md');
    expect(sent.at(-1).payload.code).toBe('FILE_SIZE_LIMIT');
  });

  test('opens 256 KiB metadata and serves only fingerprint-bound download chunks', async () => {
    const content = Buffer.alloc(7000, 0x61);
    const firstChunk = content.subarray(0, 6144);
    await fs.promises.writeFile(path.join(workspace, 'README.md'), content);
    const openRequest = request('file_markdown_open_v4_request');
    await service.handle(CLIENT_ID, openRequest);
    const opened = sent.at(-1).payload;
    expect(opened).toEqual(expect.objectContaining({
      status: 'opened',
      total_bytes: content.length,
      chunk_size: 6144,
      chunk_count: 2,
      content_sha256: sha256(content),
    }));
    expect(opened.content_base64).toBeUndefined();
    expect(opened.read_fingerprint).toMatch(/^[0-9a-f]{64}$/);

    const download = {
      cc_type: 'file_download_request',
      v: 2,
      min_v: 2,
      download_v: 2,
      authorization_scope: 'paired_workspace_markdown',
      request_id: crypto.randomUUID(),
      trace_id: crypto.randomUUID(),
      agent_id: AGENT_ID,
      workspace_id: openRequest.workspace_id,
      workspace_path: workspace,
      path: 'README.md',
      read_operation_id: opened.read_operation_id,
      read_fingerprint: opened.read_fingerprint,
      file_identity: opened.file_identity,
      content_sha256: opened.content_sha256,
      total_bytes: opened.total_bytes,
      chunk_size: opened.chunk_size,
      chunk_count: opened.chunk_count,
      chunk_index: 0,
      offset: 0,
    };
    await service.handleBoundDownload(CLIENT_ID, download);
    const chunk = sent.at(-1).payload;
    expect(chunk).toEqual(expect.objectContaining({
      status: 'ok',
      download_v: 2,
      read_fingerprint: opened.read_fingerprint,
      chunk_index: 0,
      chunk_sha256: sha256(firstChunk),
    }));
    expect(Buffer.from(chunk.content_base64, 'base64')).toEqual(firstChunk);

    await service.handleBoundDownload(CLIENT_ID, {
      ...download,
      request_id: crypto.randomUUID(),
      read_fingerprint: '0'.repeat(64),
    });
    expect(sent.at(-1).payload).toEqual(expect.objectContaining({
      status: 'error',
      code: 'FILE_CONTENT_UNSTABLE',
    }));
  });

  test('advertises inline and bound chunked Markdown capabilities and limits', () => {
    const capability = service.capability();
    const meta = collectServerMeta({ markdownFileCapability: capability });
    const probe = collectCapabilityProbe({ markdownFileCapability: capability });

    for (const payload of [meta, probe]) {
      const map = payload.capabilities.file ? payload.capability_map : payload.capabilities;
      expect(map.file_markdown_open_v3).toBe(true);
      expect(map.file_markdown_save_v3).toBe(true);
      expect(map.file_markdown_open_v4).toBe(true);
      expect(map.file_markdown_download_v2).toBe(true);
      expect(map.file_markdown_save_chunked_v1).toBe(true);
      expect(payload.file_markdown_inline_max_bytes).toBe(4096);
      expect(payload.file_markdown_chunked_max_bytes).toBe(256 * 1024);
    }
  });
});
