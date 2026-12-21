const {execFileSync} = require('child_process');

// Stamp the bundle with its build identifier (Settings › This device › Build, diagnostics).
// PORTICO_BUILD_ID wins (set by scripts/package-vega.py from --build or CI); otherwise the
// checkout's short commit, else "dev".
function buildId() {
  const given = process.env.PORTICO_BUILD_ID;
  if (given && /^[A-Za-z0-9._+-]{1,64}$/.test(given)) return given;
  try {
    const commit = execFileSync('git', ['rev-parse', '--short=9', 'HEAD'], {cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore']}).toString().trim();
    return /^[0-9a-f]{7,40}$/.test(commit) ? commit : 'dev';
  } catch {
    return 'dev';
  }
}
const stamp = buildId();
const porticoBuildId = ({types}) => ({
  name: 'portico-build-id',
  visitor: {Identifier(path) {
    if (path.node.name === '__PORTICO_BUILD_ID__' && path.isReferencedIdentifier()) path.replaceWith(types.stringLiteral(stamp));
  }},
});

module.exports = {
  presets: ['module:@react-native/babel-preset'],
  plugins: ['@amazon-devices/react-native-worklets/plugin', porticoBuildId],
};
