import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.EVERYSESSION_PROXY_DIR = join(tmpdir(), 'everysession-test-' + randomUUID());
