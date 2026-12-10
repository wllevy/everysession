import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultHubConfig, dataRoot } from './shared/paths.mjs';
import { createHub } from './hub/app.mjs';
const config = JSON.parse(
  readFileSync(process.env.EVERYSESSION_HUB_CONFIG || defaultHubConfig, 'utf8'),
);
const hub = createHub({ ...config, dataDir: config.dataDir || join(dataRoot, 'hub') });
// Keep connections from the reverse proxy reusable.
hub.server.keepAliveTimeout = 65000;
hub.server.headersTimeout = 70000;
hub.server.listen(config.port || 18449, '127.0.0.1', () =>
  console.log('EverySession hub listening', config.port || 18449),
);
process.on('SIGTERM', () => void hub.close().then(() => process.exit(0)));
process.on('SIGINT', () => void hub.close().then(() => process.exit(0)));
