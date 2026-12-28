import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { release } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { downloadFile, extractTarball, sha256File } from './integrity.mjs';

export const MARKER = '.native-build.json';
const ENV_KEYS = [
  'PATH',
  'CC',
  'CXX',
  'CFLAGS',
  'CXXFLAGS',
  'CPPFLAGS',
  'LDFLAGS',
  'AR',
  'RANLIB',
  'SDKROOT',
  'MACOSX_DEPLOYMENT_TARGET',
  'DEVELOPER_DIR',
  'CMAKE_GENERATOR',
  'CMAKE_GENERATOR_PLATFORM',
  'CMAKE_GENERATOR_TOOLSET',
  'CMAKE_GENERATOR_INSTANCE',
  'CMAKE_TOOLCHAIN_FILE',
  'CMAKE_PREFIX_PATH',
  'CMAKE_OSX_ARCHITECTURES',
  'CMAKE_OSX_DEPLOYMENT_TARGET',
  'CMAKE_BUILD_TYPE',
  'CMAKE_ARGS',
  'PKG_CONFIG_PATH',
  'PKG_CONFIG_LIBDIR',
  'VCPKG_ROOT',
  'VCPKG_TARGET_TRIPLET',
  'VCPKG_DEFAULT_TRIPLET',
  'VCPKG_DEFAULT_HOST_TRIPLET',
  'VCPKG_INSTALLED_DIR',
  'VCPKG_CHAINLOAD_TOOLCHAIN_FILE',
  'VCPKG_FEATURE_FLAGS',
  'VCPKG_OVERLAY_PORTS',
  'VCPKG_OVERLAY_TRIPLETS',
  'VCToolsVersion',
  'WindowsSDKVersion',
  'VSINSTALLDIR',
  'VCINSTALLDIR',
  'INCLUDE',
  'LIB',
  'LIBPATH',
  'CL',
  '_CL_',
  'GITHUB_WORKSPACE',
];

const digest = (data) => createHash('sha256').update(data).digest('hex');

export function targetArch(platform = process.platform, arch = process.arch, env = process.env) {
  if (platform !== 'win32') return arch;
  const triplet = env.VCPKG_TARGET_TRIPLET;
  const target = triplet ? triplet.split('-')[0] : arch;
  if (!['x64', 'arm64'].includes(target)) throw new Error(`Unsupported Windows target: ${target}`);
  return target;
}

function probe(command, args) {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30000,
    }).trim();
  } catch {
    return null;
  }
}

function optionalFileHash(file) {
  return file && existsSync(file) ? digest(readFileSync(file)) : null;
}

/** A build recipe change invalidates reuse even when the upstream source pin does not. */
export function buildIdentity(name, dep, script, dependencyMarkers = {}) {
  const env = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key] ?? null]));
  const vcpkgRoot = process.env.VCPKG_ROOT || join(process.env.GITHUB_WORKSPACE || '', 'vcpkg');
  const cmake = probe('cmake', ['--version']);
  if (!cmake) throw new Error('CMake is required to identify the native build toolchain');
  const platform = process.platform;
  const cc = process.env.CC || 'cc';
  const cxx = process.env.CXX || 'c++';
  // Visual Studio generators can locate MSVC outside PATH. Record the installed
  // VS instances as well as environment/toolchain identity and compiler versions.
  const vswhere = join(
    process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    'Microsoft Visual Studio',
    'Installer',
    'vswhere.exe',
  );
  return {
    name,
    source: dep,
    dependencies: dependencyMarkers,
    platform,
    hostArch: process.arch,
    targetArch: targetArch(),
    system: release(),
    recipe: digest(readFileSync(script)),
    helper: digest(readFileSync(import.meta.filename)),
    env,
    toolchain: {
      cmake,
      cc: probe(cc, ['--version']),
      make: probe('make', ['--version']),
      ninja: probe('ninja', ['--version']),
      nasm: probe('nasm', ['--version']),
      cxx: probe(cxx, ['--version']),
      visualStudio:
        platform === 'win32' ? probe(vswhere, ['-all', '-products', '*', '-format', 'json']) : null,
      xcode: platform === 'darwin' ? probe('xcodebuild', ['-version']) : null,
      macSdk: platform === 'darwin' ? probe('xcrun', ['--show-sdk-version']) : null,
      zlib: name === 'qpdf' ? probe('pkg-config', ['--modversion', 'zlib']) : null,
      cmakeToolchain: optionalFileHash(process.env.CMAKE_TOOLCHAIN_FILE),
      vcpkgToolchain: optionalFileHash(join(vcpkgRoot, 'scripts', 'buildsystems', 'vcpkg.cmake')),
      vcpkgStatus: optionalFileHash(join(vcpkgRoot, 'installed', 'vcpkg', 'status')),
    },
  };
}

const HEADERS = {
  mozjpeg: ['include/jpeglib.h', 'include/jconfig.h', 'include/jmorecfg.h'],
  qpdf: [
    'Buffer.hh',
    'Pl_Flate.hh',
    'QPDF.hh',
    'QPDFObjectHandle.hh',
    'QPDFPageDocumentHelper.hh',
    'QPDFPageObjectHelper.hh',
    'QPDFWriter.hh',
  ].map((file) => `include/qpdf/${file}`),
  harfbuzz: ['include/harfbuzz/hb.h', 'include/harfbuzz/hb-subset.h'],
};

const LIBS = {
  mozjpeg: ['lib/libjpeg.a'],
  qpdf: ['lib/libqpdf.a'],
  harfbuzz: ['lib/libharfbuzz.a', 'lib/libharfbuzz-subset.a'],
};
const WIN_LIBS = {
  mozjpeg: ['lib/jpeg-static.lib'],
  qpdf: ['lib/qpdf.lib', 'lib/zlib.lib'],
  harfbuzz: ['lib/harfbuzz.lib', 'lib/harfbuzz-subset.lib'],
};

/** Inspect object headers inside GNU/BSD/COFF ar archives, not the filename. */
export function hasArchiveArchitecture(bytes, platform, arch) {
  if (bytes.subarray(0, 8).toString() !== '!<arch>\n') return false;
  const expected =
    platform === 'win32'
      ? { x64: 0x8664, arm64: 0xaa64 }[arch]
      : platform === 'darwin'
        ? { x64: 0x01000007, arm64: 0x0100000c }[arch]
        : { x64: 62, arm64: 183, arm: 40 }[arch];
  if (!expected) return false;
  let objects = 0;
  let offset = 8;
  while (offset < bytes.length) {
    if (offset + 60 > bytes.length || bytes.subarray(offset + 58, offset + 60).toString() !== '`\n')
      return false;
    const name = bytes
      .subarray(offset, offset + 16)
      .toString()
      .trim();
    const count = bytes
      .subarray(offset + 48, offset + 58)
      .toString()
      .trim();
    if (!/^\d+$/.test(count)) return false;
    const size = Number(count);
    const begin = offset + 60;
    const end = begin + size;
    if (!Number.isSafeInteger(size) || end > bytes.length) return false;
    offset = end + (size % 2);
    let body = bytes.subarray(begin, end);
    let realName = name;
    if (name.startsWith('#1/')) {
      const length = Number(name.slice(3));
      if (!Number.isSafeInteger(length) || length < 1 || length > body.length) return false;
      realName = body.subarray(0, length).toString().replace(/\0+$/, '');
      body = body.subarray(length);
    }
    if (['/', '//', '/SYM64/'].includes(realName) || realName.startsWith('__.SYMDEF')) continue;
    let machine;
    if (platform === 'win32' && body.length >= 20) {
      // Standard COFF or anonymous/bigobj COFF header.
      machine = body.readUInt16LE(0);
      if (machine === 0 && body.readUInt16LE(2) === 0xffff) machine = body.readUInt16LE(6);
    } else if (platform === 'darwin' && body.length >= 32 && body.readUInt32LE(0) === 0xfeedfacf) {
      machine = body.readUInt32LE(4);
    } else if (
      platform === 'linux' &&
      body.length >= 20 &&
      body.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) &&
      body[5] === 1
    ) {
      machine = body.readUInt16LE(18);
    }
    if (machine !== expected) return false;
    objects++;
  }
  return offset === bytes.length && objects > 0;
}

async function inventory(dir, identity) {
  const requiredLibs = (identity.platform === 'win32' ? WIN_LIBS : LIBS)[identity.name];
  for (const path of [...HEADERS[identity.name], ...requiredLibs]) {
    const info = statSync(join(dir, path), { throwIfNoEntry: false });
    if (!info?.isFile() || !info.size)
      throw new Error(`Incomplete ${identity.name} installation: ${path}`);
  }
  for (const path of requiredLibs) {
    if (
      !hasArchiveArchitecture(readFileSync(join(dir, path)), identity.platform, identity.targetArch)
    ) {
      throw new Error(`Incorrect archive architecture in ${identity.name}: ${path}`);
    }
  }
  const files = [];
  function walk(parent) {
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      const path = join(parent, entry.name);
      if (path === join(dir, MARKER)) continue;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(relative(dir, path).replaceAll('\\', '/'));
      else throw new Error(`Unexpected non-file native installation entry: ${path}`);
    }
  }
  walk(dir);
  const entries = {};
  for (const path of files.sort()) entries[path] = await sha256File(join(dir, path));
  return entries;
}

export async function hasMatchingBuild(dir, identity) {
  try {
    const marker = JSON.parse(readFileSync(join(dir, MARKER), 'utf8'));
    if (JSON.stringify(marker.identity) !== JSON.stringify(identity)) return false;
    return JSON.stringify(marker.files) === JSON.stringify(await inventory(dir, identity));
  } catch {
    return false;
  }
}

/** Never modify the installed tree until a clean staged build is fully validated. */
export async function ensureNativeBuild(dir, identity, build) {
  if (await hasMatchingBuild(dir, identity)) {
    console.log(`${identity.name} already built for matching pin/toolchain, skipping.`);
    return false;
  }
  const parent = dirname(dir);
  mkdirSync(parent, { recursive: true });
  const work = mkdtempSync(join(parent, `.${identity.name}-build-`));
  const staging = join(work, 'install');
  const previous = join(work, 'previous');
  let preserveBackup = false;
  try {
    await build({ work, staging });
    const files = await inventory(staging, identity);
    writeFileSync(join(staging, MARKER), `${JSON.stringify({ identity, files }, null, 2)}\n`, {
      flag: 'wx',
    });
    if (existsSync(dir)) renameSync(dir, previous);
    try {
      renameSync(staging, dir);
    } catch (error) {
      if (existsSync(previous)) {
        try {
          renameSync(previous, dir);
        } catch (restoreError) {
          preserveBackup = true;
          throw new AggregateError(
            [error, restoreError],
            `Install failed; previous build retained at ${previous}`,
            { cause: restoreError },
          );
        }
      }
      throw error;
    }
    return true;
  } finally {
    if (!preserveBackup) rmSync(work, { recursive: true, force: true });
  }
}

/** The trusted manifest supplies the origin and digest. Extraction is never overlaid on old source files. */
export async function stageSource(dep, work) {
  const archive = join(work, 'source.tar.gz');
  const source = join(work, 'source');
  await downloadFile(dep.url, archive, { expectedSha256: dep.sha256, allowedOrigin: dep.origin });
  extractTarball(archive, source, { strip: 1 });
  if (!existsSync(join(source, 'CMakeLists.txt')))
    throw new Error('Missing CMakeLists.txt in verified archive');
  return source;
}
