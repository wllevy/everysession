import { appError } from '../shared/errors.mjs';
import { constants, generateKeyPairSync, privateDecrypt } from 'node:crypto';
import { createController } from '../deploy/session-proxy/controller.mjs';
import { proxyEnvironment } from '../deploy/session-proxy/profiles.mjs';

const actions = new Set(['status', 'test', 'use', 'add', 'edit', 'delete']);
export const isProxyAction = (action) => actions.has(action);

export function createProxyControl({ hubUrl, backends }) {
  const controller = createController();
  const available = controller.available;
  const config = available() ? controller.read() : null;
  let keys;
  const keyPair = () => (keys ??= generateKeyPairSync('rsa', { modulusLength: 3072 }));
  function decrypt(credential) {
    if (typeof credential !== 'string' || credential.length !== 512)
      throw appError('proxyCredentialsInvalid');
    try {
      return privateDecrypt(
        {
          key: keyPair().privateKey,
          padding: constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: 'sha256',
        },
        Buffer.from(credential, 'base64'),
      ).toString('utf8');
    } catch {
      throw appError('proxyKeyChanged');
    }
  }
  return {
    available,
    backend(entry) {
      if (!config) return entry;
      if (!Object.hasOwn(config.ports, entry.id))
        throw appError('proxyBackendPortMissing', { backend: entry.id });
      return { ...entry, env: { ...entry.env, ...proxyEnvironment(config, entry.id, hubUrl) } };
    },
    async request(method, { credentials, ...args } = {}) {
      if (!available()) throw appError('proxyNotInitialized');
      const action = method.slice('proxy/'.length);
      if (!isProxyAction(action)) throw appError('proxyActionUnknown');
      if (action === 'status') {
        return {
          ...(await controller.request(action)),
          credentialKey: keyPair().publicKey.export({ format: 'jwk' }),
        };
      }
      const auth =
        credentials && ['add', 'edit'].includes(action)
          ? { username: decrypt(credentials.username), password: decrypt(credentials.password) }
          : undefined;
      const count = async (ids) => {
        const lists = await Promise.all(
          ids.map(async (id) => {
            const backend = backends.get(id);
            if (!backend) throw appError('proxyBackendMismatch');
            const { rows } = await backend.index();
            return new Set(rows.filter((row) => row.status?.type === 'active').map((row) => row.id))
              .size;
          }),
        );
        return lists.reduce((total, amount) => total + amount, 0);
      };
      return controller.request(action, { ...args, auth }, count);
    },
  };
}
