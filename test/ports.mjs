// Separate loopback blocks keep the integration fixtures in the test range.
const blocks = {
  'agent.test.mjs': 28500,
  'bridge.test.mjs': 28520,
  'claude.test.mjs': 28540,
  'hub.test.mjs': 28560,
  'proxy-profiles.test.mjs': 28580,
  'settings-policy.test.mjs': 28600,
};
const used = new Map();
export function testPort(url) {
  const file = new URL(url).pathname.split('/').at(-1);
  const port = used.get(file) ?? blocks[file];
  if (port === undefined || port >= blocks[file] + 20) throw Error('Test port block exhausted');
  used.set(file, port + 1);
  return port;
}
