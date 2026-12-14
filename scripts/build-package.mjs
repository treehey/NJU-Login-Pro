// 跨平台零依赖发布包构建脚本（支持 Windows / macOS / Linux）。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(__filename), '..');
const isDev = process.argv.includes('--dev');

export const PACKAGE_FILES = Object.freeze([
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'manifest.json',
  'auth-common.js',
  'auth-slider-captcha.js',
  'auth-background-login.js',
  'auth-login-fast.js',
  'auth-session-prewarm.js',
  'auth-prewarm-bridge.js',
  'auth-form-controller.js',
  'grab-constants.js',
  'grab-timer.js',
  'grab-scope-navigator.js',
  'grab-task-model.js',
  'grab-config-store.js',
  'grab-auth-presentation.js',
  'grab-verification-engine.js',
  'grab-engine.js',
  'grab-course-provider.js',
  'grab-network-bridge.js',
  'grab-task-session.js',
  'grab-login-shield.js',
  'grab-dom-adapter.js',
  'grab-radar-ui.js',
  'grab-recovery-coordinator.js',
  'content-grab.js',
  'grab-page-ui.css',
  'grab-radar-ui.css',
  'click-captcha-worker.js',
  'popup.html',
  'popup.css',
  'popup.js',
  'icon16.png',
  'icon48.png',
  'icon128.png',
  'assets/click-captcha-model.onnx',
  'assets/click-captcha-background.png'
]);

export const PACKAGE_DIRS = Object.freeze([
  '_locales',
  'vendor'
]);

function zipDirectory(sourceDir, zipPath) {
  if (process.platform === 'win32') {
    // 直接使用 .NET ZipFile，规避 pwsh 7 与 Windows PowerShell 5.1 混用 PSModulePath 导致的 Archive 模块重载冲突。
    const script = [
      'Add-Type -AssemblyName System.IO.Compression.FileSystem',
      `[System.IO.Compression.ZipFile]::CreateFromDirectory('${sourceDir.replace(/'/g, "''")}', '${zipPath.replace(/'/g, "''")}', [System.IO.Compression.CompressionLevel]::Optimal, $false)`
    ].join('; ');
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], { stdio: 'inherit' });
    return;
  }
  execFileSync('zip', ['-qr', zipPath, '.'], { cwd: sourceDir, stdio: 'inherit' });
}

function unzipArchive(zipPath, targetDir) {
  if (process.platform === 'win32') {
    const script = [
      'Add-Type -AssemblyName System.IO.Compression.FileSystem',
      `[System.IO.Compression.ZipFile]::ExtractToDirectory('${zipPath.replace(/'/g, "''")}', '${targetDir.replace(/'/g, "''")}')`
    ].join('; ');
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], { stdio: 'inherit' });
    return;
  }
  execFileSync('unzip', ['-qo', zipPath, '-d', targetDir], { stdio: 'inherit' });
}

async function build() {
  const manifest = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8'));
  const version = manifest.version;
  const distDir = path.join(root, 'dist');
  const stagingDir = path.join(distDir, 'extension');
  const verifyDir = path.join(distDir, 'verify');
  const zipName = isDev ? `NJU-Login-Pro-dev-v${version}.zip` : `NJU-Login-Pro-v${version}.zip`;
  const zipPath = path.join(distDir, zipName);

  await rm(stagingDir, { recursive: true, force: true });
  await rm(verifyDir, { recursive: true, force: true });
  await rm(zipPath, { force: true });
  await mkdir(stagingDir, { recursive: true });

  for (const relativePath of PACKAGE_FILES) {
    const src = path.join(root, relativePath);
    const dest = path.join(stagingDir, relativePath);
    await mkdir(path.dirname(dest), { recursive: true });
    await cp(src, dest);
  }

  for (const dirName of PACKAGE_DIRS) {
    await cp(path.join(root, dirName), path.join(stagingDir, dirName), { recursive: true });
  }

  if (!isDev) {
    const popupPath = path.join(stagingDir, 'popup.html');
    const popupHtml = await readFile(popupPath, 'utf8');
    await writeFile(popupPath, popupHtml.replace('data-build="dev"', 'data-build="release"'), 'utf8');
  }

  zipDirectory(stagingDir, zipPath);
  unzipArchive(zipPath, verifyDir);

  const verifiedManifest = JSON.parse(await readFile(path.join(verifyDir, 'manifest.json'), 'utf8'));
  assert.equal(verifiedManifest.manifest_version, 3, 'Release manifest must remain Manifest V3');
  assert.ok(!(verifiedManifest.permissions || []).includes('unlimitedStorage'), 'Release package must not request unlimitedStorage');

  const verifiedPopup = await readFile(path.join(verifyDir, 'popup.html'), 'utf8');
  if (!isDev) {
    assert.match(verifiedPopup, /data-build="release"/, 'Release popup must switch build flag to release');
    assert.match(verifiedPopup, /body\[data-build="release"\] \[data-dev-only\]/, 'Release popup must hide dev-only controls');
  }

  for (const relativePath of PACKAGE_FILES) {
    await stat(path.join(verifyDir, relativePath));
  }

  await rm(stagingDir, { recursive: true, force: true });
  await rm(verifyDir, { recursive: true, force: true });

  const info = await stat(zipPath);
  const sizeMb = (info.size / (1024 * 1024)).toFixed(2);
  console.log(`Created ${zipPath} (${sizeMb} MB)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  await build();
}
