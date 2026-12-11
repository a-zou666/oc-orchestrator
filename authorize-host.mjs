import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const input = process.argv.slice(2);
if (!input.length) throw new Error('Usage: node authorize-host.mjs https://planner-api.example/v1 https://executor-api.example/v1');
const file = fileURLToPath(new URL('./manifest.json', import.meta.url));
const manifest = JSON.parse(await readFile(file, 'utf8'));
const permissions = new Set(manifest.permissions);
for (const value of input) {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Specify an HTTP(S) API root without credentials, query parameters, or fragments.');
  }
  const host = url.hostname.toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(host)) throw new Error('This CC GUI permission helper requires a DNS hostname or IPv4 address.');
  const grant = `network:${host}${url.port ? `:${url.port}` : ''}`;
  permissions.add(grant);
}
manifest.permissions = [...permissions];
await writeFile(file, JSON.stringify(manifest, null, 2) + '\n');
console.log('API hosts added to manifest.json. Reinstall this plugin directory in CC GUI to grant the updated permissions.');
