const { readFileSync } = require('fs');
const { join } = require('path');

let _version = null;

function getVersion() {
  if (_version) return _version;
  try {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8'));
    _version = pkg.version;
  } catch {
    _version = '0.0.0';
  }
  return _version;
}

module.exports = { getVersion };
