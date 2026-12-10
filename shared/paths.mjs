import { homedir } from 'node:os';
import { join } from 'node:path';

const home = homedir();
const windowsBase = join(
  process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'),
  'EverySession',
);
export const configRoot =
  process.platform === 'win32' ? windowsBase : join(home, '.config', 'everysession');
export const dataRoot =
  process.platform === 'win32' ? windowsBase : join(home, '.local', 'share', 'everysession');
export const bridgeFile = process.env.EVERYSESSION_BRIDGE_FILE || join(dataRoot, 'bridge.json');
export const defaultHubConfig = join(configRoot, 'hub.json');
export const defaultAgentConfig = join(configRoot, 'agent.json');
