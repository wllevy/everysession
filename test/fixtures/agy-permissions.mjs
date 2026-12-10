import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)));
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const { id } = JSON.parse(line);
  console.log(JSON.stringify({ id, result: { protocolVersion: 1 } }));
}
