const { RuntimeToolIDMap, UUID_PATTERN } = require('../src/runtime-tool-id-map');

describe('RuntimeToolIDMap', () => {
  test('projects Runtime IDs to one bare UUID across aliases and statuses', () => {
    const ids = new RuntimeToolIDMap();
    const pending = ids.appIDFor({ runtimeToolID: 'runtime-tool-1' });
    const executing = ids.appIDFor({ runtimeToolID: 'runtime-tool-1', runtimeRequestID: 'request-1' });
    const terminal = ids.appIDFor({ runtimeRequestID: 'request-1' });
    expect(pending).toBe(executing);
    expect(executing).toBe(terminal);
    expect(pending).toMatch(UUID_PATTERN);
    expect(pending.startsWith('tool-')).toBe(false);
  });

  test('same Runtime ID in separate turns gets a different App ID', () => {
    const first = new RuntimeToolIDMap().appIDFor({ runtimeToolID: 'reused' });
    const second = new RuntimeToolIDMap().appIDFor({ runtimeToolID: 'reused' });
    expect(first).not.toBe(second);
  });

  test('keeps Runtime tool and request namespaces distinct', () => {
    const ids = new RuntimeToolIDMap();
    const tool = ids.appIDFor({ runtimeToolID: 'same-raw-id' });
    const request = ids.appIDFor({ runtimeRequestID: 'same-raw-id' });
    expect(tool).not.toBe(request);
  });

  test('adds a later Runtime request ID to an existing tool mapping', () => {
    const ids = new RuntimeToolIDMap({
      createID: () => '00000000-0000-4000-8000-000000000103',
    });
    const appID = ids.appIDFor({ runtimeToolID: 'runtime-tool' });

    expect(ids.appIDFor({
      runtimeToolID: 'runtime-tool',
      runtimeRequestID: 'runtime-request',
    })).toBe(appID);
    expect(ids.runtimeIdentity(appID)).toEqual({
      runtimeToolID: 'runtime-tool',
      runtimeRequestID: 'runtime-request',
    });
  });

  test('clear releases active mappings', () => {
    const ids = new RuntimeToolIDMap();
    ids.appIDFor({ runtimeToolID: 'direct-tool' });
    expect(ids.size).toBe(1);
    ids.clear();
    expect(ids.size).toBe(0);
  });

  test('rejects prefixed generated IDs so old App auto-allow cannot normalize them', () => {
    const ids = new RuntimeToolIDMap({ createID: () => 'tool-00000000-0000-4000-8000-000000000000' });
    expect(() => ids.appIDFor({ runtimeToolID: 'x' })).toThrow(/bare RFC 4122 UUID/);
  });
});
