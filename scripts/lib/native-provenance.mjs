import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGunzip } from 'node:zlib';
import { downloadFile } from './integrity.mjs';
import { candidate, COMMIT, SHA256, UPSTREAM, validateManifest } from './native-policy.mjs';

const KEY_POLICY = {
  qpdf: {
    file: 'qpdf-jay-berkenbilt.asc',
    fingerprint: 'C2C96B10011FE009E6D1DF828A75D10998012C7E',
  },
  harfbuzz: {
    file: 'harfbuzz-behdad-esfahbod.asc',
    fingerprint: '2277650A4E8BDFE4B7F6BE419FEE04E5D3531115',
  },
};

export async function api(path) {
  const token = process.env.GITHUB_TOKEN;
  const response = await fetch(`https://api.github.com/repos/${path}`, {
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': 'native-provenance',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`GitHub API HTTP ${response.status}: ${path}`);
  return response.json();
}

export async function latestVersion(name, get = api) {
  const p = UPSTREAM[name];
  const release = await get(`${p.repo}/releases/latest`);
  if (release.draft !== false || release.prerelease !== false)
    throw new Error('Not a stable release');
  const version = name === 'qpdf' ? release.tag_name?.slice(1) : release.tag_name;
  candidate(name, version);
  if (release.tag_name !== p.tag(version)) throw new Error('Unexpected release tag');
  return version;
}

// Parse only exact source URL and checksum declarations. Never execute Ruby/Lua.
export function recipeDigest(name, version, text) {
  const dep = candidate(name, version);
  const lines = text.split(/\r?\n/);
  let hashes;
  if (name === 'qpdf') {
    const urls = lines.filter((line) => /^ {2}url /.test(line));
    if (urls.length !== 1 || urls[0] !== `  url "${dep.url}"`) {
      throw new Error('Homebrew source URL does not match');
    }
    hashes = lines.map((line) => /^ {2}sha256 "([a-f0-9]{64})"$/.exec(line)).filter(Boolean);
  } else {
    const urls = lines.filter((line) =>
      line
        .trimStart()
        .startsWith(
          'add_urls("https://github.com/harfbuzz/harfbuzz/archive/refs/tags/$(version).tar.gz"',
        ),
    );
    if (urls.length !== 1) throw new Error('Xmake archive URL does not match');
    hashes = lines
      .map((line) => /^\s*add_versions\("([^"]+)", "([a-f0-9]{64})"\)\s*$/.exec(line))
      .filter((match) => match?.[1] === version)
      .map((match) => [match[0], match[2]]);
  }
  if (hashes.length !== 1)
    throw new Error(`Missing or ambiguous independent digest: ${name} ${version}`);
  return hashes[0][1];
}

export async function independentEvidence(name, version, revision, get = api) {
  const p = UPSTREAM[name];
  if (!revision) {
    const commits = await get(
      `${p.recipeRepo}/commits?sha=${p.recipeBranch}&path=${p.recipePath}&per_page=1`,
    );
    revision = commits[0]?.sha;
  }
  if (!COMMIT.test(revision ?? '')) throw new Error('Invalid independent recipe revision');
  // A commit accessible from a fork is not proof that the trusted repository
  // accepted it. Require reachability from the independently maintained branch.
  const comparison = await get(
    `${p.recipeRepo}/compare/${revision}...${p.recipeBranch}?per_page=1`,
  );
  if (
    comparison.merge_base_commit?.sha !== revision ||
    !['ahead', 'identical'].includes(comparison.status)
  ) {
    throw new Error('Independent recipe commit is not on its trusted branch');
  }
  const file = await get(`${p.recipeRepo}/contents/${p.recipePath}?ref=${revision}`);
  if (file.type !== 'file' || file.path !== p.recipePath || file.encoding !== 'base64') {
    throw new Error('Unexpected independent recipe response');
  }
  const sha256 = recipeDigest(name, version, Buffer.from(file.content, 'base64').toString('utf8'));
  return { evidenceCommit: revision, sha256 };
}

// Only GnuPG's successful cryptographic result is accepted, with the exact
// primary signing fingerprint. No keyserver lookup or user trust configuration.
export function assertSignature(status, fingerprint) {
  const lines = status.split('\n').filter((line) => line.startsWith('[GNUPG:] '));
  const valid = lines.filter((line) => line.startsWith('[GNUPG:] VALIDSIG '));
  if (
    valid.length !== 1 ||
    valid[0].split(' ')[2] !== fingerprint ||
    lines.some((line) =>
      /^\[GNUPG:\] (BADSIG|ERRSIG|EXPSIG|EXPKEYSIG|REVKEYSIG|NO_PUBKEY)\b/.test(line),
    )
  ) {
    throw new Error('Untrusted OpenPGP signature');
  }
}

export function verifySignature(name, dir, args) {
  const { file, fingerprint } = KEY_POLICY[name];
  const keyring = join(dir, 'trusted.gpg');
  const key = join(import.meta.dirname, '..', 'keys', file);
  const options = ['--no-options', '--homedir', dir, '--batch', '--no-autostart'];
  execFileSync('gpg', [...options, '--yes', '--dearmor', '--output', keyring, key]);
  const status = execFileSync(
    'gpg',
    [
      ...options,
      '--no-default-keyring',
      '--keyring',
      keyring,
      '--no-auto-key-retrieve',
      '--trust-model',
      'always',
      '--status-fd',
      '1',
      ...args,
    ],
    { encoding: 'utf8' },
  );
  assertSignature(status, fingerprint);
}

export function signedManifestDigest(text, filename) {
  const matches = text
    .split(/\r?\n/)
    .map((line) => /^([a-f0-9]{64}) [ *](.+)$/.exec(line))
    .filter((match) => match?.[2] === filename);
  if (matches.length !== 1) throw new Error(`Missing or duplicate signed checksum: ${filename}`);
  return matches[0][1];
}

export function tagCommit(tag, ref, version) {
  const { payload, signature } = tag.verification ?? {};
  if (
    typeof payload !== 'string' ||
    typeof signature !== 'string' ||
    !signature.startsWith('-----BEGIN PGP SIGNATURE-----\n') ||
    tag.tag !== version ||
    tag.object?.type !== 'commit' ||
    !COMMIT.test(tag.object.sha) ||
    !payload.startsWith(`object ${tag.object.sha}\ntype commit\ntag ${version}\n`)
  ) {
    throw new Error('Invalid signed HarfBuzz tag payload');
  }
  const bytes = Buffer.from(payload + signature);
  const actual = createHash('sha1').update(`tag ${bytes.length}\0`).update(bytes).digest('hex');
  if (tag.sha !== ref || actual !== ref) throw new Error('Signed tag object mismatch');
  return tag.object.sha;
}

// GitHub's git-archive gzip contains a global PAX comment with the commit ID.
// This is an extra binding check, not a substitute for the independent SHA-256.
export async function archiveCommit(path) {
  const source = createReadStream(path);
  const unzip = createGunzip();
  source.on('error', (err) => unzip.destroy(err));
  source.pipe(unzip);
  let prefix = Buffer.alloc(0);
  try {
    for await (const chunk of unzip) {
      prefix = Buffer.concat([prefix, chunk]);
      if (prefix.length >= 1024) break;
    }
  } finally {
    source.destroy();
    unzip.destroy();
  }
  if (
    prefix.length < 1024 ||
    prefix[156] !== 103 ||
    !/^0*64\0?$/.test(prefix.subarray(124, 136).toString('ascii'))
  ) {
    throw new Error('Missing git-archive commit header');
  }
  const match = /^52 comment=([a-f0-9]{40})\n$/.exec(prefix.subarray(512, 564).toString('ascii'));
  if (!match) throw new Error('Missing git-archive commit');
  return match[1];
}

export async function verifyCandidate(
  name,
  version,
  {
    evidenceCommit,
    get = api,
    download = downloadFile,
    verify = verifySignature,
    readArchiveCommit = archiveCommit,
  } = {},
) {
  const dep = candidate(name, version);
  const p = UPSTREAM[name];
  const evidence = await independentEvidence(name, version, evidenceCommit, get);
  const release = await get(`${p.repo}/releases/tags/${p.tag(version)}`);
  if (
    release.tag_name !== p.tag(version) ||
    release.draft !== false ||
    release.prerelease !== false
  ) {
    throw new Error('Unexpected upstream release');
  }
  const dir = mkdtempSync(join(tmpdir(), 'native-proof-'));
  try {
    const filename = `${name}-${version}.tar.gz`;
    const archive = join(dir, filename);
    if (name === 'qpdf') {
      const base = `${dep.origin}/qpdf/qpdf/releases/download/v${version}`;
      const signedFile = `qpdf-${version}.sha256`;
      const sigFile = `${filename}.asc`;
      async function asset(file) {
        const assets = release.assets.filter(
          (item) =>
            item.name === file &&
            item.state === 'uploaded' &&
            item.browser_download_url === `${base}/${file}`,
        );
        if (assets.length !== 1 || !/^sha256:[a-f0-9]{64}$/.test(assets[0].digest ?? '')) {
          throw new Error(`Missing release asset: ${file}`);
        }
        const digest = assets[0].digest.slice(7);
        await download(`${base}/${file}`, join(dir, file), {
          allowedOrigin: dep.origin,
          expectedSha256: digest,
        });
        return digest;
      }
      await asset(signedFile);
      const plaintext = join(dir, 'verified-checksums.txt');
      verify(name, dir, ['--output', plaintext, '--decrypt', join(dir, signedFile)]);
      const signedDigest = signedManifestDigest(readFileSync(plaintext, 'utf8'), filename);
      if (signedDigest !== evidence.sha256)
        throw new Error('Signed manifest and Homebrew disagree');
      if ((await asset(filename)) !== signedDigest)
        throw new Error('Release digest and signed manifest disagree');
      await asset(sigFile);
      verify(name, dir, ['--verify', join(dir, sigFile), archive]);
    } else {
      const ref = await get(`${p.repo}/git/ref/tags/${version}`);
      if (
        ref.ref !== `refs/tags/${version}` ||
        ref.object?.type !== 'tag' ||
        !COMMIT.test(ref.object.sha)
      )
        throw new Error('Expected annotated HarfBuzz tag');
      const tag = await get(`${p.repo}/git/tags/${ref.object.sha}`);
      const commit = tagCommit(tag, ref.object.sha, version);
      const payload = join(dir, 'tag.payload');
      const signature = join(dir, 'tag.asc');
      writeFileSync(payload, tag.verification.payload);
      writeFileSync(signature, tag.verification.signature);
      verify(name, dir, ['--verify', signature, payload]);
      await download(dep.url, archive, {
        allowedOrigin: dep.origin,
        expectedSha256: evidence.sha256,
      });
      if ((await readArchiveCommit(archive)) !== commit)
        throw new Error('Archive does not match signed Git tag');
      dep.sourceCommit = commit;
    }
    if (!SHA256.test(evidence.sha256)) throw new Error('Invalid verified digest');
    return { ...dep, ...evidence };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function verifyManifest(manifest, baseline, options = {}) {
  validateManifest(manifest, baseline);
  for (const name of Object.keys(UPSTREAM)) {
    const dep = manifest[name];
    const verified = await verifyCandidate(name, dep.version, {
      ...options,
      evidenceCommit: dep.evidenceCommit,
    });
    if (verified.sha256 !== dep.sha256 || verified.sourceCommit !== dep.sourceCommit) {
      throw new Error(`Verified provenance disagrees with ${name} pin`);
    }
    console.log(`Verified ${name} ${dep.version} provenance`);
  }
}
