import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAuth } from '../hub/auth.mjs';

const request = (peer, ip, cf) => ({
  socket: { remoteAddress: peer },
  headers: { 'x-real-ip': ip, 'cf-connecting-ip': cf },
});
const auth = (config = {}) => createAuth({ password: 'test', ...config }, { login() {} });

test('login limits ignore client-supplied Cloudflare and forwarding headers without a trusted proxy', () => {
  for (const config of [{}, { trustProxy: true }]) {
    const a = auth(config);
    for (let i = 0; i < 12; i++)
      assert.equal(
        a.login(request('203.0.113.10', '192.0.2.' + i, '198.51.100.' + i), 'wrong').status,
        401,
      );
    assert.equal(
      a.login(request('203.0.113.10', '192.0.2.99', '198.51.100.99'), 'wrong').status,
      429,
    );
    assert.equal(a.login(request('203.0.113.11', '192.0.2.99'), 'wrong').status, 401);
  }
});

test('the local trusted proxy isolates real client limits and invalid IP headers cannot bypass them', () => {
  for (const peer of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    const a = auth({ trustProxy: true });
    for (let i = 0; i < 12; i++)
      assert.equal(a.login(request(peer, '203.0.113.10', '198.51.100.' + i), 'wrong').status, 401);
    assert.equal(a.login(request(peer, '203.0.113.10'), 'wrong').status, 429);
    assert.match(a.login(request(peer, '2001:db8::1'), 'test').cookie, /HttpOnly; Secure;/);
  }
  const a = auth({ trustProxy: true });
  for (let i = 0; i < 12; i++)
    assert.equal(a.login(request('127.0.0.1', 'invalid-' + i), 'wrong').status, 401);
  assert.equal(a.login(request('127.0.0.1', 'still-invalid'), 'wrong').status, 429);
});

test('a loopback proxy shares the peer limit when proxy trust is disabled', () => {
  const a = auth({ trustProxy: false });
  for (let i = 0; i < 12; i++)
    assert.equal(a.login(request('127.0.0.1', '192.0.2.' + i), 'wrong').status, 401);
  assert.equal(a.login(request('127.0.0.1', '192.0.2.99'), 'test').status, 429);
});
