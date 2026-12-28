// Discover versions from the fixed upstream repositories. Derive pins from
// independent, version-specific evidence and verify all candidates before
// writing the manifest. No self-computed digest is ever promoted to a pin.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertNoDowngrade, UPSTREAM, validateManifest } from './lib/native-policy.mjs';
import { latestVersion, verifyCandidate } from './lib/native-provenance.mjs';

const manifestPath = join(import.meta.dirname, 'native-deps.json');
const manifest = validateManifest(JSON.parse(readFileSync(manifestPath, 'utf8')));
const next = structuredClone(manifest);
for (const name of Object.keys(UPSTREAM)) {
  const old = manifest[name];
  const version = await latestVersion(name);
  assertNoDowngrade(version, old.version);
  const verified = await verifyCandidate(name, version, {
    evidenceCommit: version === old.version ? old.evidenceCommit : undefined,
  });
  // Keep the existing field order and avoid churn when the version is unchanged.
  if (version === old.version) {
    if (verified.sha256 !== old.sha256 || verified.sourceCommit !== old.sourceCommit) {
      throw new Error(`Existing ${name} pin does not match verified provenance`);
    }
  } else {
    next[name] = verified;
  }
}
validateManifest(next, manifest);
if (JSON.stringify(next) !== JSON.stringify(manifest)) {
  const temp = `${manifestPath}.tmp`;
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { flag: 'wx' });
  renameSync(temp, manifestPath);
}
console.log('Native dependency provenance verified; mozjpeg remains manually pinned.');
