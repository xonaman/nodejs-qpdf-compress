const ORIGIN = 'https://github.com';
const VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
export const SHA256 = /^[a-f0-9]{64}$/;
export const COMMIT = /^[a-f0-9]{40}$/;
export const UPSTREAM = {
  qpdf: {
    repo: 'qpdf/qpdf',
    tag: (v) => `v${v}`,
    recipeRepo: 'Homebrew/homebrew-core',
    recipeBranch: 'main',
    recipePath: 'Formula/q/qpdf.rb',
    url: (v) => `${ORIGIN}/qpdf/qpdf/releases/download/v${v}/qpdf-${v}.tar.gz`,
    checksumSource: (v) =>
      `PGP-signed qpdf-${v}.sha256 and detached tarball signature; Homebrew source SHA-256`,
  },
  harfbuzz: {
    repo: 'harfbuzz/harfbuzz',
    tag: (v) => v,
    recipeRepo: 'xmake-io/xmake-repo',
    recipeBranch: 'dev',
    recipePath: 'packages/h/harfbuzz/xmake.lua',
    url: (v) => `${ORIGIN}/harfbuzz/harfbuzz/archive/refs/tags/${v}.tar.gz`,
    checksumSource: () => 'Xmake source-archive SHA-256 and PGP-signed upstream Git tag',
  },
};

// No independently verified upgrade mechanism for mozjpeg yet. Never re-pin
// from its downloaded bytes. A new version needs a separately reviewed policy.
export const MOZJPEG = Object.freeze({
  version: '4.1.1',
  origin: ORIGIN,
  url: 'https://github.com/mozilla/mozjpeg/archive/refs/tags/v4.1.1.tar.gz',
  sha256: '66b1b8d6b55d263f35f27f55acaaa3234df2a401232de99b6d099e2bb0a9d196',
  checksumSource:
    'self-computed from the GitHub archive tarball (mozilla/mozjpeg publishes no release asset or checksum)',
});

export function assertVersion(version) {
  if (typeof version !== 'string' || !VERSION.test(version)) throw new Error('Invalid version');
}

export function assertNoDowngrade(version, baseline) {
  assertVersion(version);
  assertVersion(baseline);
  const a = version.split('.').map(Number);
  const b = baseline.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (a[i] > b[i]) return;
    if (a[i] < b[i]) throw new Error(`Version downgrade: ${baseline} -> ${version}`);
  }
}

export function candidate(name, version) {
  assertVersion(version);
  if (!Object.hasOwn(UPSTREAM, name)) throw new Error('Unknown upstream');
  const policy = UPSTREAM[name];
  return {
    version,
    origin: ORIGIN,
    url: policy.url(version),
    checksumSource: policy.checksumSource(version),
  };
}

function assertExactFields(object, fields, name) {
  if (!object || Object.keys(object).sort().join(',') !== fields.sort().join(',')) {
    throw new Error(`Unexpected ${name} manifest fields`);
  }
}

export function validateManifest(manifest, baseline) {
  if (!manifest || Object.keys(manifest).sort().join(',') !== 'harfbuzz,mozjpeg,qpdf') {
    throw new Error('Unsupported native dependency manifest');
  }
  for (const name of Object.keys(UPSTREAM)) {
    const dep = manifest[name];
    const expected = candidate(name, dep?.version);
    assertExactFields(
      dep,
      [
        ...Object.keys(expected),
        'sha256',
        'evidenceCommit',
        ...(name === 'harfbuzz' ? ['sourceCommit'] : []),
      ],
      name,
    );
    for (const [k, v] of Object.entries(expected)) {
      if (dep[k] !== v) throw new Error(`Invalid ${name} ${k}`);
    }
    if (
      typeof dep.sha256 !== 'string' ||
      typeof dep.evidenceCommit !== 'string' ||
      !SHA256.test(dep.sha256) ||
      !COMMIT.test(dep.evidenceCommit)
    ) {
      throw new Error(`Missing SHA-256 or independent recipe commit for ${name}`);
    }
    if (
      name === 'harfbuzz' &&
      (typeof dep.sourceCommit !== 'string' || !COMMIT.test(dep.sourceCommit))
    ) {
      throw new Error('Missing HarfBuzz signed source commit');
    }
    if (baseline) {
      const old = baseline[name];
      assertNoDowngrade(dep.version, old.version);
      if (
        dep.version === old.version &&
        (dep.sha256 !== old.sha256 || (old.sourceCommit && dep.sourceCommit !== old.sourceCommit))
      ) {
        throw new Error(`Refusing to re-pin unchanged ${name} version`);
      }
    }
  }
  assertExactFields(manifest.mozjpeg, Object.keys(MOZJPEG), 'mozjpeg');
  for (const [k, v] of Object.entries(MOZJPEG)) {
    if (manifest.mozjpeg?.[k] !== v) throw new Error(`Unreviewed mozjpeg ${k}`);
  }
  return manifest;
}
