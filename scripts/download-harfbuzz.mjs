import { execFileSync } from 'node:child_process';
import { mkdirSync, existsSync, cpSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadManifest } from './lib/integrity.mjs';
import { buildIdentity, ensureNativeBuild, stageSource } from './lib/native-build.mjs';

const { harfbuzz: dep } = loadManifest();

const root = join(import.meta.dirname, '..');
const installed = join(root, 'deps', 'harfbuzz');

const identity = buildIdentity('harfbuzz', dep, import.meta.filename);
await ensureNativeBuild(installed, identity, async ({ work, staging: depsDir }) => {
  const srcDir = await stageSource(dep, work);
  const buildDir = join(work, 'build');

  // step 2: build with CMake (minimal static build — subset library only)
  console.log('Building HarfBuzz...');
  mkdirSync(buildDir, { recursive: true });

  const cmakeArgs = [
    '-S',
    srcDir,
    '-B',
    buildDir,
    '-DCMAKE_BUILD_TYPE=Release',
    '-DCMAKE_POSITION_INDEPENDENT_CODE=ON',
    '-DBUILD_SHARED_LIBS=OFF',
    '-DHB_BUILD_SUBSET=ON',
    '-DHB_BUILD_RASTER=OFF',
    '-DHB_BUILD_VECTOR=OFF',
    '-DHB_BUILD_GPU=OFF',
    '-DHB_HAVE_FREETYPE=OFF',
    '-DHB_HAVE_GLIB=OFF',
    '-DHB_HAVE_ICU=OFF',
    '-DHB_HAVE_GOBJECT=OFF',
    '-DHB_BUILD_TESTS=OFF',
    `-DCMAKE_INSTALL_PREFIX=${depsDir}`,
  ];

  if (process.platform === 'linux') {
    cmakeArgs.push('-DCMAKE_C_FLAGS=-fPIC', '-DCMAKE_CXX_FLAGS=-fPIC');
  }

  if (process.platform === 'darwin') {
    cmakeArgs.push(
      `-DCMAKE_OSX_ARCHITECTURES=${identity.targetArch === 'x64' ? 'x86_64' : identity.targetArch}`,
    );
  }

  if (process.platform === 'win32') {
    const vcpkgRoot = process.env.VCPKG_ROOT || join(process.env.GITHUB_WORKSPACE || '', 'vcpkg');
    if (existsSync(join(vcpkgRoot, 'scripts', 'buildsystems', 'vcpkg.cmake'))) {
      const triplet = process.env.VCPKG_TARGET_TRIPLET || `${process.arch}-windows-static`;
      cmakeArgs.push(
        `-DCMAKE_TOOLCHAIN_FILE=${join(vcpkgRoot, 'scripts', 'buildsystems', 'vcpkg.cmake')}`,
        `-DVCPKG_TARGET_TRIPLET=${triplet}`,
      );
    }
    const targetArch = (process.env.VCPKG_TARGET_TRIPLET || '').split('-')[0] || process.arch;
    if (targetArch === 'arm64') {
      cmakeArgs.push('-A', 'arm64');
    }
    cmakeArgs.push('-DCMAKE_POLICY_DEFAULT_CMP0091=NEW');
    cmakeArgs.push('-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded');
    cmakeArgs.splice(cmakeArgs.indexOf('-DCMAKE_BUILD_TYPE=Release'), 1);
  }

  execFileSync('cmake', cmakeArgs, { stdio: 'inherit' });

  const buildArgs = ['--build', buildDir, '--parallel'];
  if (process.platform === 'win32') {
    buildArgs.push('--config', 'Release');
  }
  execFileSync('cmake', buildArgs, { stdio: 'inherit' });

  // step 3: install headers and libraries
  console.log('Installing to deps/harfbuzz...');
  mkdirSync(join(depsDir, 'lib'), { recursive: true });
  mkdirSync(join(depsDir, 'include', 'harfbuzz'), { recursive: true });

  // copy public headers from source
  const srcHeaders = join(srcDir, 'src');
  const headerFiles = readdirSync(srcHeaders).filter((f) => f.startsWith('hb') && f.endsWith('.h'));
  for (const h of headerFiles) {
    cpSync(join(srcHeaders, h), join(depsDir, 'include', 'harfbuzz', h));
  }

  // also copy generated config header
  const generatedHeader = join(buildDir, 'src', 'config.h');
  if (existsSync(generatedHeader)) {
    cpSync(generatedHeader, join(depsDir, 'include', 'harfbuzz', 'config.h'));
  }

  // copy static libraries — CMake may place them in the build root or src/
  const isLibFile = (f) => (f.endsWith('.a') || f.endsWith('.lib')) && f.includes('harfbuzz');

  let libsCopied = 0;
  const libSearchDirs = [
    buildDir,
    join(buildDir, 'src'),
    join(buildDir, 'Release'),
    join(buildDir, 'src', 'Release'),
  ];
  for (const dir of libSearchDirs) {
    if (!existsSync(dir)) continue;
    const libs = readdirSync(dir).filter(isLibFile);
    for (const lib of libs) {
      cpSync(join(dir, lib), join(depsDir, 'lib', lib));
      console.log(`Copied ${lib} from ${dir}`);
      libsCopied++;
    }
  }
  if (libsCopied === 0) {
    console.error('No HarfBuzz static libraries found!');
    console.error('Searched:', libSearchDirs.join(', '));
    throw new Error('harfbuzz build failed');
  }
});
console.log(`harfbuzz ${dep.version} installed to ${installed}`);
