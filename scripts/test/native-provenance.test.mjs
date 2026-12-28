import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import test from 'node:test';
import { assertNoDowngrade, validateManifest } from '../lib/native-policy.mjs';
import {
  assertSignature,
  independentEvidence,
  recipeDigest,
  signedManifestDigest,
  tagCommit,
  verifyCandidate,
  verifyManifest,
} from '../lib/native-provenance.mjs';

const manifest = () => JSON.parse(readFileSync(new URL('../native-deps.json', import.meta.url)));
const sha = 'a'.repeat(64);
const commit = 'b'.repeat(40);
const fingerprint = 'C2C96B10011FE009E6D1DF828A75D10998012C7E';
const qurl = 'https://github.com/qpdf/qpdf/releases/download/v12.4.4/qpdf-12.4.4.tar.gz';
const hurl = 'https://github.com/harfbuzz/harfbuzz/archive/refs/tags/$(version).tar.gz';
const qrecipe = `  url "${qurl}"\n  sha256 "${sha}"\n`;
const hrecipe = `    add_urls("${hurl}")\n    add_versions("15.2.0", "${sha}")\n`;

test('rejects stale provenance labels, missing hashes and unapproved origins', () => {
  for (const fields of [
    { checksumSource: 'official PGP-signed release manifest (qpdf-12.3.2.sha256)' },
    { sha256: undefined },
    { targets: {} },
    { evidenceCommit: '../dev' },
    { origin: 'https://example.com' },
    { url: 'https://github.com/other/repo/archive/refs/tags/v12.4.4.tar.gz' },
  ]) {
    const m = manifest();
    Object.assign(m.qpdf, fields);
    assert.throws(() => validateManifest(m));
  }
  assert.doesNotThrow(() => validateManifest(manifest()));
});

test('rejects downgrade, same-version re-pin, changes to mozjpeg and unknown dependency', () => {
  assert.throws(() => assertNoDowngrade('12.4.3', '12.4.4'), /downgrade/);
  assert.throws(() => assertNoDowngrade('12.4.4-rc1', '12.4.4'), /Invalid/);
  assert.doesNotThrow(() => assertNoDowngrade('12.10.0', '12.4.4'));
  const m = manifest();
  m.qpdf.sha256 = sha;
  assert.throws(() => validateManifest(m, manifest()), /re-pin/);
  m.mozjpeg.sha256 = sha;
  assert.throws(() => validateManifest(m), /mozjpeg/);
  m.other = m.qpdf;
  assert.throws(() => validateManifest(m), /Unsupported/);
});

test('requires a valid signature from the exact pinned key', () => {
  assertSignature(`[GNUPG:] VALIDSIG ${fingerprint} more\n`, fingerprint);
  assert.throws(() => assertSignature('[GNUPG:] GOODSIG key uid', fingerprint), /Untrusted/);
  assert.throws(() => assertSignature(`[GNUPG:] VALIDSIG ${commit}\n`, fingerprint), /Untrusted/);
  assert.throws(
    () =>
      assertSignature(`[GNUPG:] VALIDSIG ${fingerprint}\n[GNUPG:] REVKEYSIG key\n`, fingerprint),
    /Untrusted/,
  );
});

test('requires a unique matching signed checksum, not a different release or filename', () => {
  const name = 'qpdf-12.4.4.tar.gz';
  assert.equal(signedManifestDigest(`${sha}  ${name}\n`, name), sha);
  for (const txt of [
    `${sha}  qpdf-12.3.2.tar.gz\n`,
    `${sha}  ${name}.asc\n`,
    `${sha}  ${name}\n${sha}  ${name}\n`,
  ]) {
    assert.throws(() => signedManifestDigest(txt, name), /Missing or duplicate/);
  }
});

test('independent source parser checks exact archive format, version and single digest', () => {
  assert.equal(recipeDigest('qpdf', '12.4.4', qrecipe), sha);
  assert.equal(recipeDigest('harfbuzz', '15.2.0', hrecipe), sha);
  assert.throws(() => recipeDigest('qpdf', '12.4.3', qrecipe), /URL/);
  assert.throws(
    () => recipeDigest('harfbuzz', '15.2.0', hrecipe.replace('.tar.gz', '.tar.xz')),
    /URL/,
  );
  assert.throws(() => recipeDigest('harfbuzz', '15.1.0', hrecipe), /digest/);
  assert.throws(() => recipeDigest('harfbuzz', '15.2.0', hrecipe + hrecipe), /URL/);
  assert.throws(() => recipeDigest('qpdf', '12.4.4', qrecipe + `  sha256 "${sha}"\n`), /ambiguous/);
});

test('independent recipe revision must be reachable from trusted branch', async () => {
  const get = async (path) => {
    assert.equal(path, `Homebrew/homebrew-core/compare/${commit}...main?per_page=1`);
    return { status: 'diverged', merge_base_commit: { sha: 'c'.repeat(40) } };
  };
  await assert.rejects(independentEvidence('qpdf', '12.4.4', commit, get), /trusted branch/);
});

function tagFixture() {
  const payload = `object ${commit}\ntype commit\ntag 15.2.0\ntagger Fixture <test@example.invalid> 1 +0000\n\nrelease\n`;
  const signature = '-----BEGIN PGP SIGNATURE-----\nfixture\n-----END PGP SIGNATURE-----\n';
  const bytes = Buffer.from(payload + signature);
  const ref = createHash('sha1').update(`tag ${bytes.length}\0`).update(bytes).digest('hex');
  return {
    ref,
    object: { sha: commit, type: 'commit' },
    tag: '15.2.0',
    sha: ref,
    verification: { payload, signature },
  };
}

test('signed tag payload binds requested version, object and tag hash', () => {
  const tag = tagFixture();
  assert.equal(tagCommit(tag, tag.ref, '15.2.0'), commit);
  assert.throws(() => tagCommit(tag, tag.ref, '15.2.1'), /payload/);
  assert.throws(() => tagCommit(tag, 'c'.repeat(40), '15.2.0'), /object mismatch/);
  tag.verification.payload += 'changed';
  assert.throws(() => tagCommit(tag, tag.ref, '15.2.0'), /object mismatch/);
});

function fixture(
  name,
  { signedSha = sha, archiveSha = sha, signatureError = false, sourceCommit = commit } = {},
) {
  const qpdf = name === 'qpdf';
  const version = qpdf ? '12.4.4' : '15.2.0';
  const tag = tagFixture();
  const base = qurl.slice(0, qurl.lastIndexOf('/'));
  const calls = [];
  return {
    calls,
    get: async (path) => {
      if (path.includes('/compare/'))
        return { status: 'ahead', merge_base_commit: { sha: commit } };
      if (path.includes('/contents/'))
        return {
          type: 'file',
          encoding: 'base64',
          path: qpdf ? 'Formula/q/qpdf.rb' : 'packages/h/harfbuzz/xmake.lua',
          content: Buffer.from(qpdf ? qrecipe : hrecipe).toString('base64'),
        };
      if (path.includes('/releases/tags/')) {
        return {
          tag_name: qpdf ? 'v12.4.4' : version,
          draft: false,
          prerelease: false,
          assets: ['qpdf-12.4.4.sha256', 'qpdf-12.4.4.tar.gz', 'qpdf-12.4.4.tar.gz.asc'].map(
            (file) => ({
              name: file,
              state: 'uploaded',
              digest: `sha256:${file.endsWith('.tar.gz') ? archiveSha : sha}`,
              browser_download_url: `${base}/${file}`,
            }),
          ),
        };
      }
      if (path.includes('/git/ref/tags/'))
        return { ref: 'refs/tags/15.2.0', object: { type: 'tag', sha: tag.ref } };
      if (path.includes('/git/tags/')) return tag;
      throw new Error(`Unexpected request: ${path}`);
    },
    download: async (url, dest, options) => {
      calls.push(['download', url, options.expectedSha256]);
      writeFileSync(dest, basename(dest));
    },
    verify: (_name, _dir, args) => {
      calls.push(['verify', args]);
      if (signatureError) throw new Error('Bad signature');
      if (args[0] === '--output') writeFileSync(args[1], `${signedSha}  qpdf-12.4.4.tar.gz\n`);
    },
    readArchiveCommit: async () => sourceCommit,
    evidenceCommit: commit,
  };
}

test('QPDF candidate requires signatures plus matching signed and independent SHA-256', async () => {
  const f = fixture('qpdf');
  const dep = await verifyCandidate('qpdf', '12.4.4', f);
  assert.equal(dep.sha256, sha);
  assert.equal(f.calls.filter((c) => c[0] === 'verify').length, 2);
  await assert.rejects(
    verifyCandidate('qpdf', '12.4.4', fixture('qpdf', { signedSha: 'b'.repeat(64) })),
    /disagree/,
  );
  await assert.rejects(
    verifyCandidate('qpdf', '12.4.4', fixture('qpdf', { archiveSha: 'b'.repeat(64) })),
    /disagree/,
  );
  await assert.rejects(
    verifyCandidate('qpdf', '12.4.4', fixture('qpdf', { signatureError: true })),
    /Bad signature/,
  );
});

test('HarfBuzz candidate requires independent gzip SHA-256 and matching signed source commit', async () => {
  const f = fixture('harfbuzz');
  const dep = await verifyCandidate('harfbuzz', '15.2.0', f);
  assert.equal(dep.sha256, sha);
  assert.equal(dep.sourceCommit, commit);
  assert.equal(f.calls.find((c) => c[0] === 'download')[2], sha);
  await assert.rejects(
    verifyCandidate('harfbuzz', '15.2.0', fixture('harfbuzz', { sourceCommit: 'c'.repeat(40) })),
    /does not match/,
  );
  await assert.rejects(
    verifyCandidate('harfbuzz', '15.2.0', fixture('harfbuzz', { signatureError: true })),
    /Bad signature/,
  );
});

test('CI compares verified provenance against the committed SHA pin', async () => {
  const m = manifest();
  m.qpdf.evidenceCommit = commit;
  await assert.rejects(verifyManifest(m, undefined, fixture('qpdf')), /disagrees/);
});
