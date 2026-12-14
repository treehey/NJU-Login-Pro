// 零依赖静态代码质量门禁：语法检查、安全 DOM 注入检查、主线程阻塞调用检查与多端打包白名单一致性检查。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGE_FILES } from './build-package.mjs';

const __filename = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(__filename), '..');

const RUNTIME_JS_FILES = [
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
  'click-captcha-worker.js',
  'popup.js'
];

// 1. 语法完整性检查（node --check）
for (const file of RUNTIME_JS_FILES) {
  execFileSync(process.execPath, ['--check', path.join(root, file)], { stdio: 'pipe' });
}

// 2. 安全与阻塞式弹窗门禁
for (const file of RUNTIME_JS_FILES) {
  const source = await readFile(path.join(root, file), 'utf8');
  assert.doesNotMatch(
    source,
    /(?<![.\w])(?:window\.)?alert\s*\(/,
    `${file} must not call blocking alert(); use non-blocking panel feedback or toast instead.`
  );
  assert.doesNotMatch(
    source,
    /\.innerHTML\s*=\s*`[^`]*\$\{/,
    `${file} must not interpolate dynamic values into innerHTML templates (DOM XSS risk).`
  );
}

// 3. Popup 主机名安全匹配与只读初始化检查
const popupSource = await readFile(path.join(root, 'popup.js'), 'utf8');
assert.doesNotMatch(
  popupSource,
  /url\.includes\(['"]xk\.nju\.edu\.cn['"]\)/,
  'popup.js must compare parsed hostname rather than substring matching url (prevents CAS ?service= misdetection).'
);
assert.match(popupSource, /function parseTabHostname/, 'popup.js must parse tab URL hostnames explicitly.');

// 4. 校验 build-package.ps1 与 build-package.mjs 白名单完全同步
const ps1Source = await readFile(path.join(root, 'scripts/build-package.ps1'), 'utf8');
const ps1Entries = new Set(Array.from(
  ps1Source.matchAll(/^\s*'([^']+)'\s*,?\s*$/gm),
  match => match[1].replaceAll('\\', '/')
));
for (const file of PACKAGE_FILES) {
  assert.equal(ps1Entries.has(file), true, `build-package.ps1 is missing ${file} declared in build-package.mjs`);
}
for (const entry of ps1Entries) {
  if (entry === '_locales' || entry === 'vendor') continue;
  assert.equal(PACKAGE_FILES.includes(entry), true, `build-package.mjs is missing ${entry} declared in build-package.ps1`);
}

// 5. 校验 manifest.json 中所有 JS/CSS 运行文件都受本门禁覆盖
const manifest = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8'));
const manifestJs = new Set([
  manifest.background?.service_worker,
  ...manifest.content_scripts.flatMap(entry => entry.js || []),
  'popup.js'
].filter(Boolean));
for (const file of manifestJs) {
  assert.equal(RUNTIME_JS_FILES.includes(file), true, `Runtime JS ${file} from manifest.json must be covered by verify-code-quality.mjs`);
}

console.log(`Code quality gates passed (${RUNTIME_JS_FILES.length} runtime JS files syntax-checked & audited).`);
