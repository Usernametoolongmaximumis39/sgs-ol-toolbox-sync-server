import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startManagedSync } from './server.mjs';

// The parent and Windows sign-in launcher use the same profile and cache.
const root = process.argv[2];
const version = JSON.parse(await readFile(new URL('../../server-version.json', import.meta.url), 'utf8')).version;
const { controlPort, secret } = JSON.parse(await readFile(join(root, 'control.json'), 'utf8'));
const service = await startManagedSync({ dataDir: join(root, 'data'), port: 17439, adminPort: controlPort,
  embedded: { version, secret } });
for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => { void service.close(); });
