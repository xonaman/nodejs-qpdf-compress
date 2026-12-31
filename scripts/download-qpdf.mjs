import { execFileSync } from 'node:child_process';
import { mkdirSync, existsSync, cpSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadManifest } from './lib/integrity.mjs';
import { buildIdentity, ensureNativeBuild, stageSource, MARKER } from './lib/native-build.mjs';

const { qpdf: dep } = loadManifest();

const root = join(import.meta.dirname, '..');
const installed = join(root, 'deps', 'qpdf');

// Ensure direct invocations cannot use an old or partial mozjpeg installation.
execFileSync(process.execPath, [join(root, 'scripts', 'download-mozjpeg.mjs')], {
  stdio: 'inherit',
});
const mozjpegMarker = JSON.parse(readFileSync(join(root, 'deps', 'mozjpeg', MARKER), 'utf8'));

const identity = buildIdentity('qpdf', dep, import.meta.filename, { mozjpeg: mozjpegMarker });
await ensureNativeBuild(installed, identity, async ({ work, staging: depsDir }) => {
  const srcDir = await stageSource(dep, work);
  const buildDir = join(work, 'build');

  // step 2: build with CMake
  console.log('Building QPDF...');
  mkdirSync(buildDir, { recursive: true });

  const cmakeArgs = [
    '-S',
    srcDir,
    '-B',
    buildDir,
    '-DCMAKE_BUILD_TYPE=Release',
    '-DCMAKE_POSITION_INDEPENDENT_CODE=ON',
    '-DBUILD_SHARED_LIBS=OFF',
    '-DBUILD_STATIC_LIBS=ON',
    '-DREQUIRE_CRYPTO_NATIVE=ON',
    '-DUSE_IMPLICIT_CRYPTO=OFF',
    '-DBUILD_DOC=OFF',
    `-DCMAKE_INSTALL_PREFIX=${depsDir}`,
  ];

  // force -fPIC for static library objects on Linux — CMAKE_POSITION_INDEPENDENT_CODE
  // alone is not always respected by QPDF's CMake targets
  if (process.platform === 'linux') {
    cmakeArgs.push('-DCMAKE_C_FLAGS=-fPIC', '-DCMAKE_CXX_FLAGS=-fPIC -fvisibility=hidden');
  }

  if (process.platform === 'darwin') {
    // match the addon's -fvisibility=hidden so exception typeinfo pointers are
    // consistent and catch(std::exception&) works across the static link boundary
    cmakeArgs.push('-DCMAKE_CXX_VISIBILITY_PRESET=hidden', '-DCMAKE_VISIBILITY_INLINES_HIDDEN=ON');
  }

  if (process.platform === 'darwin') {
    cmakeArgs.push(
      `-DCMAKE_OSX_ARCHITECTURES=${identity.targetArch === 'x64' ? 'x86_64' : identity.targetArch}`,
    );
  }

  // point QPDF at vendored mozjpeg
  const mozjpegDir = join(root, 'deps', 'mozjpeg');
  if (existsSync(join(mozjpegDir, 'include', 'jpeglib.h'))) {
    // try lib/ then lib64/ (some CMake installs use lib64 on Linux)
    const libDir = existsSync(join(mozjpegDir, 'lib')) ? 'lib' : 'lib64';
    const libExt = process.platform === 'win32' ? 'jpeg-static.lib' : 'libjpeg.a';

    // QPDF uses pkg_check_modules first, then falls back to find_path/find_library
    // with custom variable names LIBJPEG_H_PATH and LIBJPEG_LIB_PATH.

    // 1) set PKG_CONFIG_PATH so pkg-config finds mozjpeg's libjpeg.pc (Linux/macOS)
    const pkgConfigDir = join(mozjpegDir, libDir, 'pkgconfig');
    const existing = process.env.PKG_CONFIG_PATH || '';
    process.env.PKG_CONFIG_PATH = existing ? `${pkgConfigDir}:${existing}` : pkgConfigDir;

    // 2) set QPDF's cmake cache vars for the find_path/find_library fallback (Windows)
    cmakeArgs.push(
      `-DLIBJPEG_H_PATH:PATH=${join(mozjpegDir, 'include')}`,
      `-DLIBJPEG_LIB_PATH:FILEPATH=${join(mozjpegDir, libDir, libExt)}`,
    );

    // 3) add mozjpeg to CMAKE_PREFIX_PATH as a belt-and-suspenders fallback
    cmakeArgs.push(`-DCMAKE_PREFIX_PATH=${mozjpegDir}`);
  } else {
    console.error('mozjpeg not found — run "node scripts/download-mozjpeg.mjs" first');
    throw new Error('qpdf build failed');
  }

  // zlib 1.4 renamed the MSVC static archive to libzs.lib.
  const windowsZlibNames = ['libzs.lib', 'zlib.lib', 'zs.lib', 'zlibstatic.lib'];

  // on Windows, use vcpkg for zlib (mozjpeg is vendored separately)
  if (process.platform === 'win32') {
    const vcpkgRoot = process.env.VCPKG_ROOT || join(process.env.GITHUB_WORKSPACE || '', 'vcpkg');
    if (existsSync(join(vcpkgRoot, 'scripts', 'buildsystems', 'vcpkg.cmake'))) {
      const triplet = process.env.VCPKG_TARGET_TRIPLET || `${process.arch}-windows-static`;
      cmakeArgs.push(
        `-DCMAKE_TOOLCHAIN_FILE=${join(vcpkgRoot, 'scripts', 'buildsystems', 'vcpkg.cmake')}`,
        `-DVCPKG_TARGET_TRIPLET=${triplet}`,
      );

      // qpdf locates zlib via pkg-config first, then falls back to find_path/
      // find_library. The GitHub Windows image no longer ships pkg-config and the
      // fallback misses the vcpkg tree, so point qpdf's ZLIB_*_PATH cache vars
      // straight at the vcpkg-installed static zlib (mirrors LIBJPEG_*_PATH).
      const vcpkgInstalled = join(vcpkgRoot, 'installed', triplet);
      const zlibLib = windowsZlibNames
        .map((n) => join(vcpkgInstalled, 'lib', n))
        .find((p) => existsSync(p));
      cmakeArgs.push(`-DZLIB_H_PATH:PATH=${join(vcpkgInstalled, 'include')}`);
      if (zlibLib) {
        cmakeArgs.push(`-DZLIB_LIB_PATH:FILEPATH=${zlibLib}`);
      }

      // cross-compile for ARM64 when triplet indicates it
      if (triplet.startsWith('arm64')) {
        cmakeArgs.push('-A', 'arm64');
      }
    }
    // force static CRT (/MT) to match node-gyp
    cmakeArgs.push('-DCMAKE_POLICY_DEFAULT_CMP0091=NEW');
    cmakeArgs.push('-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded');
    // MSVC uses multi-config generator — specify release at build time instead
    cmakeArgs.splice(cmakeArgs.indexOf('-DCMAKE_BUILD_TYPE=Release'), 1);
  }

  execFileSync('cmake', cmakeArgs, { stdio: 'inherit' });
  const buildArgs = ['--build', buildDir, '--parallel', '--target', 'libqpdf'];
  if (process.platform === 'win32') {
    buildArgs.push('--config', 'Release');
  }
  execFileSync('cmake', buildArgs, { stdio: 'inherit' });

  // step 3: install headers and library
  console.log('Installing to deps/qpdf...');
  mkdirSync(join(depsDir, 'lib'), { recursive: true });
  mkdirSync(join(depsDir, 'include'), { recursive: true });

  // copy headers
  cpSync(join(srcDir, 'include', 'qpdf'), join(depsDir, 'include', 'qpdf'), { recursive: true });

  // also copy generated config header
  const generatedInclude = join(buildDir, 'include', 'qpdf');
  if (existsSync(generatedInclude)) {
    cpSync(generatedInclude, join(depsDir, 'include', 'qpdf'), { recursive: true, force: true });
  }

  // copy static library
  const libqpdfDir = join(buildDir, 'libqpdf');
  const isLibFile = (f) =>
    (f.endsWith('.a') || f.endsWith('.lib')) && (f.startsWith('libqpdf') || f.startsWith('qpdf'));
  const staticLibs = readdirSync(libqpdfDir).filter(isLibFile);

  if (staticLibs.length === 0) {
    // try Release subdirectory (multi-config generators)
    const releaseDir = join(libqpdfDir, 'Release');
    if (existsSync(releaseDir)) {
      const releaseLibs = readdirSync(releaseDir).filter(isLibFile);
      for (const lib of releaseLibs) {
        cpSync(join(releaseDir, lib), join(depsDir, 'lib', lib));
        console.log(`Copied ${lib}`);
      }
    }
  } else {
    for (const lib of staticLibs) {
      cpSync(join(libqpdfDir, lib), join(depsDir, 'lib', lib));
      console.log(`Copied ${lib}`);
    }
  }

  // step 4: on Windows, copy vcpkg zlib static lib and headers for binding.gyp
  if (process.platform === 'win32') {
    const triplet = process.env.VCPKG_TARGET_TRIPLET || `${process.arch}-windows-static`;
    const vcpkgRoot = process.env.VCPKG_ROOT || '';

    // vcpkg packages may be in the CMake build dir or the global vcpkg root
    const candidateLibDirs = [
      join(buildDir, 'vcpkg_installed', triplet, 'lib'),
      join(vcpkgRoot, 'installed', triplet, 'lib'),
    ];

    const vcpkgLibDir = candidateLibDirs.find((d) => existsSync(d));
    if (!vcpkgLibDir) {
      console.error('vcpkg lib dir not found; checked:', candidateLibDirs);
      throw new Error('qpdf build failed');
    }
    // Normalize the static archive name for binding.gyp.
    const zlibSrc = windowsZlibNames.map((n) => join(vcpkgLibDir, n)).find((p) => existsSync(p));
    if (!zlibSrc) {
      console.error(
        `zlib static lib not found in ${vcpkgLibDir}. Contents:`,
        readdirSync(vcpkgLibDir),
      );
      throw new Error('qpdf build failed');
    }
    cpSync(zlibSrc, join(depsDir, 'lib', 'zlib.lib'));
    console.log(`Copied ${zlibSrc} -> deps/qpdf/lib/zlib.lib`);
  }
});
console.log(`qpdf ${dep.version} installed to ${installed}`);
