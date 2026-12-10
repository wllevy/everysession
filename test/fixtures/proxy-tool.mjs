#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename } from 'node:path';
const [, path, action, ...args] = process.argv;
if (basename(path) === 'curl') {
  const proxy = args[args.indexOf('--proxy') + 1];
  if (
    process.env.EVERYSESSION_FAIL_PROXY &&
    existsSync(process.env.EVERYSESSION_FAIL_PROXY) &&
    proxy === readFileSync(process.env.EVERYSESSION_FAIL_PROXY, 'utf8')
  )
    process.exit(1);
  process.stdout.write('loc=US\n200 0.01');
} else {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const config = JSON.parse(Buffer.concat(chunks));
  if (action === 'run') {
    for (const inbound of config.inbounds)
      createServer((socket) => socket.end()).listen(inbound.listen_port, inbound.listen);
  }
}
