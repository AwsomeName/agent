const path = require('path');
const {
  inferPrefixFromPackageRoot,
  inferPrefixFromChatccBin,
  npmInstallGlobalArgs,
  npmListGlobalArgs,
  manualUpgradeCommand,
} = require('../src/npm-prefix');

describe('npm prefix helpers', () => {
  test('infers user npm prefix from installed package root', () => {
    const root = path.join('/home/test/.npm-global', 'lib', 'node_modules', 'chatcc-agent');
    expect(inferPrefixFromPackageRoot(root)).toBe('/home/test/.npm-global');
  });

  test('infers system npm prefix from installed package root', () => {
    const root = path.join('/usr/local', 'lib', 'node_modules', 'chatcc-agent');
    expect(inferPrefixFromPackageRoot(root)).toBe('/usr/local');
  });

  test('infers npm prefix from chatcc executable path', () => {
    expect(inferPrefixFromChatccBin('/home/test/.npm-global/bin/chatcc')).toBe('/home/test/.npm-global');
  });

  test('builds npm global install/list args with prefix', () => {
    expect(npmInstallGlobalArgs('chatcc-agent@latest', '/home/test/.npm-global')).toEqual([
      'install', '-g', '--include=optional', '--foreground-scripts',
      '--prefix', '/home/test/.npm-global', 'chatcc-agent@latest',
    ]);
    expect(npmListGlobalArgs('chatcc-agent', '/home/test/.npm-global')).toEqual([
      'list', '-g', '--prefix', '/home/test/.npm-global', 'chatcc-agent', '--json', '--depth=0',
    ]);
  });

  test('manual upgrade command pins the inferred prefix', () => {
    expect(manualUpgradeCommand('/home/test/.npm-global')).toBe(
      "npm install -g --include=optional --foreground-scripts --prefix '/home/test/.npm-global' chatcc-agent@latest && chatcc restart",
    );
  });
});
