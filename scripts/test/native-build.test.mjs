import { strict as assert } from 'node:assert';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  ensureNativeBuild,
  hasMatchingBuild,
  hasArchiveArchitecture,
  targetArch,
  MARKER,
} from '../lib/native-build.mjs';

// Synthetic binary object headers exercise the same portable archive parser on every CI host.
function object(platform, arch) {
  const body = Buffer.alloc(64);
  if (platform === 'win32') body.writeUInt16LE({ x64: 0x8664, arm64: 0xaa64 }[arch]);
  else if (platform === 'darwin') {
    body.writeUInt32LE(0xfeedfacf);
    body.writeUInt32LE({ x64: 0x1000007, arm64: 0x100000c }[arch], 4);
  } else {
    body.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
    body.writeUInt16LE({ x64: 62, arm64: 183, arm: 40 }[arch], 18);
  }
  return body;
}
function member(name, body) {
  const header = [
    name.padEnd(16),
    ''.padEnd(12),
    ''.padEnd(6),
    ''.padEnd(6),
    ''.padEnd(8),
    String(body.length).padEnd(10),
    '`\n',
  ].join('');
  return Buffer.concat([Buffer.from(header), body, Buffer.alloc(body.length % 2, 10)]);
}
function archive(...members) {
  return Buffer.concat([Buffer.from('!<arch>\n'), ...members]);
}

test('native archive architecture validation checks all actual members', () => {
  for (const platform of ['linux', 'darwin', 'win32']) {
    const one = object(platform, 'x64');
    const other = object(platform, 'arm64');
    const bytes = archive(
      member('/', Buffer.alloc(4)),
      member('one.o/', one),
      member('two.o/', one),
    );
    assert.equal(hasArchiveArchitecture(bytes, platform, 'x64'), true);
    assert.equal(hasArchiveArchitecture(bytes, platform, 'arm64'), false);
    assert.equal(
      hasArchiveArchitecture(
        archive(member('one.o/', one), member('two.o/', other)),
        platform,
        'x64',
      ),
      false,
    );
    assert.equal(
      hasArchiveArchitecture(archive(member('one.o/', Buffer.alloc(64))), platform, 'x64'),
      false,
    );
    assert.equal(hasArchiveArchitecture(bytes.subarray(0, -1), platform, 'x64'), false);
  }
  // BSD archive extended names, and GNU long-name references.
  const body = object('darwin', 'arm64');
  assert.equal(
    hasArchiveArchitecture(
      archive(
        member('#1/12', Buffer.concat([Buffer.from('__.SYMDEF\0\0\0'), Buffer.alloc(4)])),
        member('#1/8', Buffer.concat([Buffer.from('test.o\0\0'), body])),
      ),
      'darwin',
      'arm64',
    ),
    true,
  );
  assert.equal(
    hasArchiveArchitecture(
      archive(member('//', Buffer.from('longname.o/\n')), member('/0', object('linux', 'arm'))),
      'linux',
      'arm',
    ),
    true,
  );
  assert.equal(
    targetArch('win32', 'x64', { VCPKG_TARGET_TRIPLET: 'arm64-windows-static' }),
    'arm64',
  );
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'native-build-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'mozjpeg');
  const identity = {
    name: 'mozjpeg',
    platform: 'linux',
    targetArch: 'x64',
    source: { version: '4.1.1', sha256: 'a'.repeat(64) },
    recipe: 'recipe',
    env: { CFLAGS: '-O2' },
  };
  let builds = 0;
  const build = async ({ staging, work }, arch = identity.targetArch) => {
    assert.equal(existsSync(staging), false);
    assert.equal(existsSync(join(work, 'build')), false);
    builds++;
    mkdirSync(join(staging, 'include'), { recursive: true });
    mkdirSync(join(staging, 'lib'));
    for (const h of ['jpeglib.h', 'jconfig.h', 'jmorecfg.h'])
      writeFileSync(join(staging, 'include', h), 'header');
    writeFileSync(
      join(staging, 'lib/libjpeg.a'),
      archive(member('jpeg.o/', object('linux', arch))),
    );
  };
  return { dir, identity, build, builds: () => builds };
}

test('fresh successful build writes marker, exact matching build reuses', async (t) => {
  const f = fixture(t);
  assert.equal(await ensureNativeBuild(f.dir, f.identity, f.build), true);
  assert.equal(await hasMatchingBuild(f.dir, f.identity), true);
  assert.equal(await ensureNativeBuild(f.dir, f.identity, f.build), false);
  assert.equal(f.builds(), 1);
});

test('old source pin, flags, and target architecture changes rebuild', async (t) => {
  const f = fixture(t);
  await ensureNativeBuild(f.dir, f.identity, f.build);
  const changedPin = { ...f.identity, source: { ...f.identity.source, sha256: 'b'.repeat(64) } };
  assert.equal(await ensureNativeBuild(f.dir, changedPin, f.build), true);
  const changedFlags = { ...changedPin, env: { CFLAGS: '-O3' } };
  assert.equal(await ensureNativeBuild(f.dir, changedFlags, f.build), true);
  const arm = { ...changedFlags, targetArch: 'arm64' };
  assert.equal(await ensureNativeBuild(f.dir, arm, (context) => f.build(context, 'arm64')), true);
  assert.equal(await hasMatchingBuild(f.dir, arm), true);
  assert.equal(f.builds(), 4);
});

test('missing library, malformed marker and changed files force fresh builds', async (t) => {
  const f = fixture(t);
  await ensureNativeBuild(f.dir, f.identity, f.build);
  rmSync(join(f.dir, 'lib/libjpeg.a'));
  assert.equal(await ensureNativeBuild(f.dir, f.identity, f.build), true);
  writeFileSync(join(f.dir, MARKER), '{');
  assert.equal(await ensureNativeBuild(f.dir, f.identity, f.build), true);
  writeFileSync(join(f.dir, 'include/jconfig.h'), 'modified');
  assert.equal(await ensureNativeBuild(f.dir, f.identity, f.build), true);
  writeFileSync(join(f.dir, 'lib/libjpeg.a'), archive(member('jpeg.o/', object('linux', 'arm64'))));
  assert.equal(await ensureNativeBuild(f.dir, f.identity, f.build), true);
  rmSync(join(f.dir, MARKER));
  assert.equal(await ensureNativeBuild(f.dir, f.identity, f.build), true);
  assert.equal(f.builds(), 6);
});

test('failed staged build leaves old complete install intact; retry can recover', async (t) => {
  const f = fixture(t);
  await ensureNativeBuild(f.dir, f.identity, f.build);
  const oldMarker = readFileSync(join(f.dir, MARKER), 'utf8');
  const changed = { ...f.identity, recipe: 'new' };
  await assert.rejects(
    ensureNativeBuild(f.dir, changed, async ({ staging }) => {
      mkdirSync(staging);
      writeFileSync(join(staging, 'partial'), 'incomplete');
      throw new Error('interrupted');
    }),
    /interrupted/,
  );
  assert.equal(readFileSync(join(f.dir, MARKER), 'utf8'), oldMarker);
  assert.equal(await hasMatchingBuild(f.dir, changed), false);
  await assert.rejects(
    ensureNativeBuild(f.dir, changed, (ctx) => f.build(ctx, 'arm64')),
    /architecture/,
  );
  assert.equal(readFileSync(join(f.dir, MARKER), 'utf8'), oldMarker);
  assert.equal(await ensureNativeBuild(f.dir, changed, f.build), true);
  assert.equal(existsSync(join(f.dir, 'partial')), false);
});

test('first failed build leaves no installed completion marker', async (t) => {
  const f = fixture(t);
  await assert.rejects(
    ensureNativeBuild(f.dir, f.identity, async ({ staging }) => {
      mkdirSync(staging);
    }),
    /Incomplete/,
  );
  assert.equal(existsSync(f.dir), false);
  assert.equal(await ensureNativeBuild(f.dir, f.identity, f.build), true);
});
