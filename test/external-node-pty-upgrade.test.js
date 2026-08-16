const fs = require('fs');
const os = require('os');
const path = require('path');
const { SUPPORTED_NODE_PTY_VERSION } = require('../src/external-node-pty');
const { globalNodeModulesDir } = require('../src/npm-upgrade');

describe('external node-pty upgrade ownership', () => {
  let prefix;
  let modulesRoot;
  let agentRoot;
  let nodePtyRoot;

  beforeEach(() => {
    prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-external-pty-upgrade-'));
    modulesRoot = globalNodeModulesDir(prefix);
    agentRoot = path.join(modulesRoot, 'chatcc-agent');
    nodePtyRoot = path.join(modulesRoot, 'node-pty');
    fs.mkdirSync(agentRoot, { recursive: true });
    fs.mkdirSync(nodePtyRoot, { recursive: true });
    fs.writeFileSync(path.join(agentRoot, 'old-agent'), 'old');
    fs.writeFileSync(path.join(nodePtyRoot, 'package.json'), JSON.stringify({
      name: 'node-pty',
      version: SUPPORTED_NODE_PTY_VERSION,
    }));
    fs.writeFileSync(path.join(nodePtyRoot, 'user-compiled-native-build'), 'working');
  });

  afterEach(() => {
    fs.rmSync(prefix, { recursive: true, force: true });
  });

  test('replacing the complete Agent directory does not touch the sibling package', () => {
    fs.rmSync(agentRoot, { recursive: true, force: true });
    fs.mkdirSync(agentRoot, { recursive: true });
    fs.writeFileSync(path.join(agentRoot, 'new-agent'), 'new');

    expect(fs.readFileSync(
      path.join(nodePtyRoot, 'user-compiled-native-build'),
      'utf8'
    )).toBe('working');
    expect(JSON.parse(fs.readFileSync(
      path.join(nodePtyRoot, 'package.json'),
      'utf8'
    )).version).toBe(SUPPORTED_NODE_PTY_VERSION);
  });

  test('the ownership layout has no nested Agent node-pty directory', () => {
    expect(nodePtyRoot).toBe(path.join(modulesRoot, 'node-pty'));
    expect(fs.existsSync(path.join(agentRoot, 'node_modules', 'node-pty'))).toBe(false);
  });
});
