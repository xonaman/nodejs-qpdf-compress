import { readFileSync } from 'node:fs';
import { loadManifest } from './lib/integrity.mjs';
import { verifyManifest } from './lib/native-provenance.mjs';

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--baseline')) {
  throw new Error('Usage: verify-native-provenance.mjs [--baseline FILE]');
}
const baseline = args.length ? JSON.parse(readFileSync(args[1], 'utf8')) : undefined;
await verifyManifest(loadManifest(), baseline);
