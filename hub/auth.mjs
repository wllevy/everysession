import { appError, errorPayload } from '../shared/errors.mjs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
export function equal(a, b) {
  const x = Buffer.from(a || ''),
    y = Buffer.from(b || '');
  return x.length === y.length && timingSafeEqual(x, y);
}
export function createAuth(config, store) {
  const attempts = new Map();
  return {
    token(req) {
      return /(?:^|;\s*)session=([^;]+)/.exec(req.headers.cookie || '')?.[1];
    },
    login(req, password) {
      const peer = req.socket.remoteAddress,
        forwarded = req.headers['x-real-ip'],
        local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer),
        ip = config.trustProxy && local && isIP(forwarded || '') ? forwarded : peer;
      const now = Date.now(),
        recent = (attempts.get(ip) || []).filter((t) => now - t < 600000);
      if (recent.length >= 12)
        return { status: 429, ...errorPayload(appError('loginRateLimited')) };
      if (!equal(password, config.password)) {
        recent.push(now);
        attempts.set(ip, recent);
        return { status: 401, ...errorPayload(appError('loginPasswordIncorrect')) };
      }
      attempts.delete(ip);
      const token = randomBytes(32).toString('base64url');
      store.login(token, now + 30 * 86400000);
      return {
        cookie: `session=${token}; HttpOnly; ${config.secureCookie === false ? '' : 'Secure; '}SameSite=Strict; Path=/; Max-Age=2592000`,
      };
    },
    cleanup() {
      store.cleanupLogins();
      for (const [ip, times] of attempts)
        if (times.at(-1) < Date.now() - 600000) attempts.delete(ip);
    },
  };
}
