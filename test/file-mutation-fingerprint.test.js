const {
  buildFileMutationFingerprint,
  canonicalizeJCS,
} = require('../src/file-mutation-fingerprint');

const authorization = {
  actual_sender: 'studio-client-001',
  agent_id: 'agent-im-id',
  session_id: 'sess-001',
  workspace_id: 'ws_28d13c2f2a8d9302aa40',
};

const vectors = [
  {
    name: 'write',
    input: {
      operation: 'write',
      operation_id: '019d1f5b-e774-7fe2-8588-54f70ea92ff0',
      operation_created_at: 1774347609972,
      operation_expires_at: 1774434009972,
      overwrite: false,
      recursive: false,
      path: 'src/large.json',
      encoding: 'utf8',
      total_bytes: 1048576,
      content_sha256: '1'.repeat(64),
      expected_sha256: '2'.repeat(64),
    },
    canonical: '{"authorization":{"actual_sender":"studio-client-001","agent_id":"agent-im-id","session_id":"sess-001","workspace_id":"ws_28d13c2f2a8d9302aa40"},"content_sha256":"1111111111111111111111111111111111111111111111111111111111111111","encoding":"utf8","expected_sha256":"2222222222222222222222222222222222222222222222222222222222222222","fingerprint_v":1,"operation":"write","operation_created_at":1774347609972,"operation_expires_at":1774434009972,"operation_id":"019d1f5b-e774-7fe2-8588-54f70ea92ff0","overwrite":false,"path":"src/large.json","recursive":false,"total_bytes":1048576}',
    hash: '0cc234b88db8d17e9e77dca1e46501d688f06ba45ec054f0cf57182fe2ef1068',
  },
  {
    name: 'create_file',
    input: {
      operation: 'create_file',
      operation_id: '019d1f5b-e775-7fe2-8588-54f70ea92ff1',
      operation_created_at: 1774347609973,
      operation_expires_at: 1774434009973,
      overwrite: false,
      recursive: false,
      path: 'src/new-file.txt',
      kind: 'file',
      encoding: 'utf8',
      total_bytes: 6,
      content_sha256: '5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03',
    },
    canonical: '{"authorization":{"actual_sender":"studio-client-001","agent_id":"agent-im-id","session_id":"sess-001","workspace_id":"ws_28d13c2f2a8d9302aa40"},"content_sha256":"5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03","encoding":"utf8","fingerprint_v":1,"kind":"file","operation":"create_file","operation_created_at":1774347609973,"operation_expires_at":1774434009973,"operation_id":"019d1f5b-e775-7fe2-8588-54f70ea92ff1","overwrite":false,"path":"src/new-file.txt","recursive":false,"total_bytes":6}',
    hash: '79df197ce2ca277d87c2c6b89ab933b9c88ede8ddffd475f66ac3722904ea374',
  },
  {
    name: 'rename',
    input: {
      operation: 'rename',
      operation_id: '019d1f5b-e777-7fe2-8588-54f70ea92ff3',
      operation_created_at: 1774347609975,
      operation_expires_at: 1774434009975,
      overwrite: false,
      recursive: false,
      source_path: 'src/old-name.txt',
      destination_path: 'src/new-name.txt',
    },
    canonical: '{"authorization":{"actual_sender":"studio-client-001","agent_id":"agent-im-id","session_id":"sess-001","workspace_id":"ws_28d13c2f2a8d9302aa40"},"destination_path":"src/new-name.txt","fingerprint_v":1,"operation":"rename","operation_created_at":1774347609975,"operation_expires_at":1774434009975,"operation_id":"019d1f5b-e777-7fe2-8588-54f70ea92ff3","overwrite":false,"recursive":false,"source_path":"src/old-name.txt"}',
    hash: '89687af919b985f8adbf74867dca4633d14190375b33dfcbebd8609d78917f6e',
  },
  {
    name: 'delete',
    input: {
      operation: 'delete',
      operation_id: '019d1f5b-e778-7fe2-8588-54f70ea92ff4',
      operation_created_at: 1774347609976,
      operation_expires_at: 1774434009976,
      overwrite: false,
      recursive: false,
      path: 'src/obsolete.txt',
      expected_sha256: '3'.repeat(64),
    },
    canonical: '{"authorization":{"actual_sender":"studio-client-001","agent_id":"agent-im-id","session_id":"sess-001","workspace_id":"ws_28d13c2f2a8d9302aa40"},"expected_sha256":"3333333333333333333333333333333333333333333333333333333333333333","fingerprint_v":1,"operation":"delete","operation_created_at":1774347609976,"operation_expires_at":1774434009976,"operation_id":"019d1f5b-e778-7fe2-8588-54f70ea92ff4","overwrite":false,"path":"src/obsolete.txt","recursive":false}',
    hash: '258e6a9c858e712139e90b10a73ced130e17aeacc1608db3193673e86d751ace',
  },
];

describe('file mutation fingerprint_v1', () => {
  test.each(vectors)('matches the frozen $name golden vector', vector => {
    const result = buildFileMutationFingerprint(vector.input, authorization);
    expect(result.object).toEqual(JSON.parse(vector.canonical));
    expect(result.canonical).toBe(vector.canonical);
    expect(result.sha256).toBe(vector.hash);
  });

  test('create_directory uses the fifth exact logical template', () => {
    const result = buildFileMutationFingerprint({
      operation: 'create_directory',
      operation_id: '019d1f5b-e776-7fe2-8588-54f70ea92ff2',
      operation_created_at: 1774347609974,
      operation_expires_at: 1774434009974,
      overwrite: false,
      recursive: false,
      path: 'src/new-directory',
      kind: 'directory',
    }, authorization);
    expect(result.object).toEqual({
      authorization,
      fingerprint_v: 1,
      kind: 'directory',
      operation: 'create_directory',
      operation_created_at: 1774347609974,
      operation_expires_at: 1774434009974,
      operation_id: '019d1f5b-e776-7fe2-8588-54f70ea92ff2',
      overwrite: false,
      path: 'src/new-directory',
      recursive: false,
    });
  });

  test('inline and chunked transport metadata do not affect write/create fingerprints', () => {
    for (const vector of vectors.filter(item => ['write', 'create_file'].includes(item.name))) {
      const inline = buildFileMutationFingerprint({
        ...vector.input,
        content_base64: 'ignored-inline-payload',
      }, authorization);
      const chunked = buildFileMutationFingerprint({
        ...vector.input,
        transfer_id: '11111111-1111-4111-8111-111111111111',
        chunk_count: 256,
        chunk_index: 7,
      }, authorization);
      expect(chunked).toEqual(inline);
    }
  });

  test.each([
    ['non-v7 id', { operation_id: '11111111-1111-4111-8111-111111111111' }],
    ['timestamp mismatch', { operation_created_at: 1774347609973 }],
    ['wrong lifetime', { operation_expires_at: 1774434009973 }],
    ['non-NFC path', { path: 'src/cafe\u0301.txt' }],
    ['unknown operation', { operation: 'copy' }],
    ['unsafe integer', { operation_created_at: Number.MAX_SAFE_INTEGER + 1 }],
    ['unsupported encoding', { encoding: 'utf16' }],
    ['oversized content', { total_bytes: 2097153 }],
    ['forbidden logical member', { kind: 'file' }],
  ])('rejects %s', (_label, override) => {
    expect(() => buildFileMutationFingerprint({
      ...vectors[0].input,
      ...override,
    }, authorization)).toThrow(expect.objectContaining({
      code: 'FILE_INVALID_REQUEST',
    }));
  });

  test('rejects a UUIDv7 operation timestamp beyond the frozen clock skew', () => {
    expect(() => buildFileMutationFingerprint(vectors[0].input, authorization, {
      now: vectors[0].input.operation_created_at - 300001,
    })).toThrow(expect.objectContaining({ code: 'FILE_INVALID_REQUEST' }));
  });

  test('JCS sorts nested keys and rejects values outside the JSON data model', () => {
    expect(canonicalizeJCS({ z: 1, a: { y: true, x: 'ok' } }))
      .toBe('{"a":{"x":"ok","y":true},"z":1}');
    expect(() => canonicalizeJCS({ value: Number.POSITIVE_INFINITY }))
      .toThrow(expect.objectContaining({ code: 'FILE_INVALID_REQUEST' }));
    expect(() => canonicalizeJCS({ value: undefined }))
      .toThrow(expect.objectContaining({ code: 'FILE_INVALID_REQUEST' }));
  });
});

describe('file mutation fingerprint_v2 paired workspace operations', () => {
  test('matches the direct empty-file golden vector without a Session', () => {
    const result = buildFileMutationFingerprint({
      operation: 'create_file',
      operation_id: '019d1f5b-e775-7fe2-8588-54f70ea92ff1',
      operation_created_at: 1774347609973,
      operation_expires_at: 1774434009973,
      overwrite: false,
      recursive: false,
      path: 'new-file.txt',
      kind: 'file',
      encoding: 'utf8',
      total_bytes: 0,
      content_sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    }, {
      actual_sender: 'classic-client-001',
      agent_id: 'agent-im-id',
      scope: 'paired_workspace',
      workspace_id: 'ws_28d13c2f2a8d9302aa40',
      workspace_path: '/home/lc/ai_completion',
    });
    expect(result.canonical).toBe('{"authorization":{"actual_sender":"classic-client-001","agent_id":"agent-im-id","scope":"paired_workspace","workspace_id":"ws_28d13c2f2a8d9302aa40","workspace_path":"/home/lc/ai_completion"},"content_sha256":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855","encoding":"utf8","fingerprint_v":2,"kind":"file","operation":"create_file","operation_created_at":1774347609973,"operation_expires_at":1774434009973,"operation_id":"019d1f5b-e775-7fe2-8588-54f70ea92ff1","overwrite":false,"path":"new-file.txt","recursive":false,"total_bytes":0}');
    expect(result.sha256).toBe('8fc29a6dae6406def3f0534c75cca3fa1b304150823967eafe64d0eda19d6d23');
  });

  test('matches a direct same-directory rename without a Session', () => {
    const result = buildFileMutationFingerprint(vectors[2].input, {
      actual_sender: 'classic-client-001',
      agent_id: 'agent-im-id',
      scope: 'paired_workspace',
      workspace_id: 'workspace',
      workspace_path: '/workspace',
    });
    expect(result.object).toEqual(expect.objectContaining({
      fingerprint_v: 2,
      operation: 'rename',
      source_path: 'src/old-name.txt',
      destination_path: 'src/new-name.txt',
    }));
    expect(result.object.authorization).not.toHaveProperty('session_id');
  });

  test('rejects direct authorization for operations outside create and rename', () => {
    expect(() => buildFileMutationFingerprint(vectors[0].input, {
      actual_sender: 'classic-client-001',
      agent_id: 'agent-im-id',
      scope: 'paired_workspace',
      workspace_id: 'workspace',
      workspace_path: '/workspace',
    })).toThrow(expect.objectContaining({ code: 'FILE_INVALID_REQUEST' }));
  });
});
