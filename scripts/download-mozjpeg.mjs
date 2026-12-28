import { execFileSync } from 'node:child_process';
import { mkdirSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadManifest } from './lib/integrity.mjs';
import { buildIdentity, ensureNativeBuild, stageSource } from './lib/native-build.mjs';

const { mozjpeg: dep } = loadManifest();

const root = join(import.meta.dirname, '..');
const installed = join(root, 'deps', 'mozjpeg');

const identity = buildIdentity('mozjpeg', dep, import.meta.filename);
await ensureNativeBuild(installed, identity, async ({ work, staging: depsDir }) => {
  const srcDir = await stageSource(dep, work);
  const buildDir = join(work, 'build');

  // step 2: build with CMake
  console.log('Building mozjpeg...');
  mkdirSync(buildDir, { recursive: true });

  const cmakeArgs = [
    '-S',
    srcDir,
    '-B',
    buildDir,
    '-DCMAKE_BUILD_TYPE=Release',
    '-DCMAKE_POSITION_INDEPENDENT_CODE=ON',
    '-DCMAKE_POLICY_VERSION_MINIMUM=3.5',
    '-DENABLE_STATIC=ON',
    '-DENABLE_SHARED=OFF',
    '-DPNG_SUPPORTED=OFF',
    '-DWITH_TURBOJPEG=OFF',
    `-DCMAKE_INSTALL_LIBDIR=${join(depsDir, 'lib')}`,
    `-DCMAKE_INSTALL_PREFIX=${depsDir}`,
  ];

  // force -fPIC on Linux
  if (process.platform === 'linux') {
    cmakeArgs.push('-DCMAKE_C_FLAGS=-fPIC', '-DCMAKE_CXX_FLAGS=-fPIC');
  }

  // match node-gyp's deployment target on macOS to avoid linker warnings
  if (process.platform === 'darwin') {
    cmakeArgs.push('-DCMAKE_OSX_DEPLOYMENT_TARGET=11.0');
  }

  if (process.platform === 'darwin') {
    cmakeArgs.push(
      `-DCMAKE_OSX_ARCHITECTURES=${identity.targetArch === 'x64' ? 'x86_64' : identity.targetArch}`,
    );
  }

  // Windows multi-config generator
  if (process.platform === 'win32') {
    cmakeArgs.push('-DCMAKE_POLICY_DEFAULT_CMP0091=NEW');
    cmakeArgs.push('-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded');
    cmakeArgs.splice(cmakeArgs.indexOf('-DCMAKE_BUILD_TYPE=Release'), 1);

    // cross-compile for ARM64 when VCPKG_TARGET_TRIPLET indicates it
    const triplet = process.env.VCPKG_TARGET_TRIPLET || '';
    if (triplet.startsWith('arm64')) {
      // use lowercase 'arm64' — mozjpeg's CMakeLists.txt checks
      // CMAKE_GENERATOR_PLATFORM with a case-sensitive regex ("arm64")
      cmakeArgs.push('-A', 'arm64');
      cmakeArgs.push('-DNEON_INTRINSICS=ON');
    }
  }

  execFileSync('cmake', cmakeArgs, { stdio: 'inherit' });

  const buildArgs = ['--build', buildDir, '--parallel'];
  if (process.platform === 'win32') {
    buildArgs.push('--config', 'Release');
  }
  execFileSync('cmake', buildArgs, { stdio: 'inherit' });

  // step 3: install
  console.log('Installing to deps/mozjpeg...');
  const installArgs = ['--install', buildDir];
  if (process.platform === 'win32') {
    installArgs.push('--config', 'Release');
  }
  execFileSync('cmake', installArgs, { stdio: 'inherit' });

  // mozjpeg 4.1.1 normalizes its libdir to an absolute path, so configure and
  // install entirely inside staging. Relocate generated package metadata before
  // promotion; QPDF's pkg-config/CMake discovery must point at the final tree.
  function relocateMetadata(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) relocateMetadata(path);
      else if (entry.isFile() && /\.(pc|cmake)$/.test(entry.name)) {
        const original = readFileSync(path, 'utf8');
        const text = original
          .replaceAll(depsDir, installed)
          .replaceAll(depsDir.replaceAll('\\', '/'), installed.replaceAll('\\', '/'));
        if (text !== original) writeFileSync(path, text);
      }
    }
  }
  relocateMetadata(depsDir);

  // verify installation
  if (!existsSync(join(depsDir, 'include', 'jpeglib.h'))) {
    console.error('mozjpeg install failed: jpeglib.h not found');
    throw new Error('mozjpeg build failed');
  }

  // find the static library (varies by platform and install layout)
  const libDirs = ['lib', 'lib64'].map((d) => join(depsDir, d));
  const libNames = ['libjpeg.a', 'jpeg-static.lib', 'jpeg.lib'];
  let foundLib = false;
  for (const dir of libDirs) {
    if (!existsSync(dir)) continue;
    for (const name of libNames) {
      if (existsSync(join(dir, name))) {
        foundLib = true;
        console.log(`Found static library: ${join(dir, name)}`);
        break;
      }
    }
    if (foundLib) break;
  }

  if (!foundLib) {
    // list what we have for debugging
    for (const dir of libDirs) {
      if (existsSync(dir)) {
        console.log(`Contents of ${dir}:`, readdirSync(dir));
      }
    }
    console.error('mozjpeg install failed: static library not found');
    throw new Error('mozjpeg build failed');
  }
});
console.log(`mozjpeg ${dep.version} installed to ${installed}`);
