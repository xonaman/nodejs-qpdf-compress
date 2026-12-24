// Exercise a local release candidate, not an already published package. No
// install lifecycle scripts, source-build fallback, or publication is allowed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { extractTarball, sha256File } from '../scripts/lib/integrity.mjs';

const [archiveArg, arch] = process.argv.slice(2);
assert.ok(
  archiveArg && ['x64', 'arm64'].includes(arch),
  'usage: verify-macos-prebuild.mjs <tar.gz> <x64|arm64>',
);
assert.equal(process.platform, 'darwin');
assert.equal(process.arch, arch, 'Node must run natively on the target architecture');
const expected = arch === 'x64' ? 'x86_64' : 'arm64';
const host = execFileSync('uname', ['-m'], { encoding: 'utf8' }).trim();
assert.equal(host, expected);
if (process.env.RUNNER_ARCH) {
  assert.equal(process.env.RUNNER_ARCH, arch === 'x64' ? 'X64' : 'ARM64');
}
const root = resolve(import.meta.dirname, '..');
const archive = resolve(archiveArg);
const addon = 'build/Release/qpdf_compress.node';
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const pinKey = `darwin-${arch}`;
assert.equal(basename(archive), `${pkg.name}-v${pkg.version}-${pinKey}.tar.gz`);

function checkArchitecture(file) {
  const actual = execFileSync('lipo', ['-archs', file], { encoding: 'utf8' }).trim();
  assert.equal(actual, expected, `Unexpected architecture in ${file}`);
  console.log(`${file}: ${actual}`);
}

for (const library of [
  'deps/qpdf/lib/libqpdf.a',
  'deps/harfbuzz/lib/libharfbuzz.a',
  'deps/harfbuzz/lib/libharfbuzz-subset.a',
  'deps/mozjpeg/lib/libjpeg.a',
]) {
  checkArchitecture(join(root, library));
}
checkArchitecture(join(root, addon));

const temp = mkdtempSync(join(tmpdir(), 'qpdf-prebuild-'));
const manifest = join(root, 'scripts', 'prebuilds.json');
const originalManifest = readFileSync(manifest);
try {
  const extracted = join(temp, 'extracted');
  extractTarball(archive, extracted);
  checkArchitecture(join(extracted, addon));
  // Native dependencies are statically linked; dynamic lookup is legitimate
  // for Node-API symbols, but not for these libraries. The v0.8.2 Intel
  // artifact had unresolved symbols from all three despite a successful link.
  const undefinedSymbols = execFileSync('nm', ['-u', join(extracted, addon)], { encoding: 'utf8' });
  const unresolved = undefinedSymbols.split('\n').filter((line) => /QPDF|_hb_|_jpeg_/.test(line));
  assert.deepEqual(unresolved, [], 'unresolved native dependency symbols');
  const expectedBinary = await sha256File(join(root, addon));
  assert.equal(
    await sha256File(join(extracted, addon)),
    expectedBinary,
    'tarball differs from built addon',
  );

  // Compile the public JS API and pack the local candidate with its archive pin,
  // just as the release job does. Restore the checkout manifest even on failure.
  execFileSync('npm', ['run', 'build:ts'], { cwd: root, stdio: 'inherit' });
  let packed;
  try {
    writeFileSync(
      manifest,
      JSON.stringify({ [pinKey]: await sha256File(archive) }, null, 2) + '\n',
    );
    const output = execFileSync(
      'npm',
      ['pack', '--ignore-scripts', '--json', '--pack-destination', temp],
      { cwd: root, encoding: 'utf8' },
    );
    packed = join(temp, JSON.parse(output)[0].filename);
  } finally {
    writeFileSync(manifest, originalManifest);
  }
  const consumer = join(temp, 'consumer');
  // --ignore-scripts ensures the installer cannot download an earlier release
  // or silently compile a fallback.
  mkdirSync(consumer);
  writeFileSync(
    join(consumer, 'package.json'),
    '{"name":"prebuild-smoke","version":"1.0.0","private":true}\n',
  );
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', packed], {
    cwd: consumer,
    stdio: 'inherit',
  });
  const installed = join(consumer, 'node_modules', pkg.name);
  assert.ok(!existsSync(join(installed, addon)), 'unexpected addon before extraction');
  const pins = JSON.parse(readFileSync(join(installed, 'scripts', 'prebuilds.json'), 'utf8'));
  const integrity = await import(
    pathToFileURL(join(installed, 'scripts', 'lib', 'integrity.mjs')).href
  );
  assert.equal(
    (await integrity.verifyPrebuild(archive, pinKey, pins)).ok,
    true,
    'archive pin mismatch',
  );
  integrity.extractTarball(archive, installed);
  assert.equal(
    await sha256File(join(installed, addon)),
    expectedBinary,
    'installed addon differs from archive',
  );
  checkArchitecture(join(installed, addon));

  // Resolve the public import from a clean consumer, not from this checkout.
  const smoke = readFileSync(join(root, 'test', 'smoke-prebuild.mjs'));
  const entry = join(consumer, 'smoke.mjs');
  writeFileSync(entry, smoke);
  execFileSync(process.execPath, [entry, join(root, 'test', 'fixtures')], {
    cwd: consumer,
    stdio: 'inherit',
  });
  console.log(`Verified ${pinKey} release archive and installed public import (${expectedBinary})`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
