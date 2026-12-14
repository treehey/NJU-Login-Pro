// 零依赖语义化版本升级工具：统一同步 manifest.json、package.json、CHANGELOG.md、docs/README.md 并生成 Release Notes 模板。
// 用法：node scripts/bump-version.mjs <patch|minor|major|x.y.z> [--date YYYY-MM-DD]
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(__filename), '..');

function parseArgs(argv) {
  const args = argv.slice(2);
  let target = '';
  let date = new Date().toISOString().slice(0, 10);
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--date' && args[i + 1]) {
      date = args[i + 1];
      i += 1;
    } else if (!target) {
      target = args[i];
    }
  }
  return { target, date };
}

function computeNextVersion(current, target) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(current);
  if (!match) throw new Error(`Invalid current version: ${current}`);
  let [major, minor, patch] = match.slice(1).map(Number);
  if (target === 'major') return `${major + 1}.0.0`;
  if (target === 'minor') return `${major}.${minor + 1}.0`;
  if (target === 'patch') return `${major}.${minor}.${patch + 1}`;
  if (/^\d+\.\d+\.\d+$/.test(target)) return target;
  throw new Error('Usage: npm run version:bump -- <patch|minor|major|x.y.z> [--date YYYY-MM-DD]');
}

const { target, date } = parseArgs(process.argv);
if (!target) {
  console.error('Usage: npm run version:bump -- <patch|minor|major|x.y.z> [--date YYYY-MM-DD]');
  process.exit(1);
}
if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
  console.error(`Invalid --date format (expected YYYY-MM-DD): ${date}`);
  process.exit(1);
}

const manifestPath = path.join(root, 'manifest.json');
const pkgPath = path.join(root, 'package.json');
const changelogPath = path.join(root, 'CHANGELOG.md');
const docsIndexPath = path.join(root, 'docs', 'README.md');

const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
const nextVersion = computeNextVersion(manifest.version, target);

manifest.version = nextVersion;
pkg.version = nextVersion;
await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');

const changelog = await readFile(changelogPath, 'utf8');
const versionHeader = `## v${nextVersion} - ${date}`;
if (!changelog.includes(`## v${nextVersion} -`)) {
  const updatedChangelog = changelog.replace(
    /^## Unreleased\r?\n/m,
    `## Unreleased\n\n${versionHeader}\n`
  );
  await writeFile(changelogPath, updatedChangelog, 'utf8');
}

const releaseNotesPath = path.join(root, 'docs', `RELEASE_NOTES_v${nextVersion}.md`);
if (!existsSync(releaseNotesPath)) {
  const template = [
    `# NJU Login Pro v${nextVersion}`,
    '',
    '请在此补充本次发布的用户可见更新说明。',
    '',
    '## 安装',
    '',
    `- 手动安装用户请下载本 Release 下的 \`NJU-Login-Pro-v${nextVersion}.zip\`，不要下载 GitHub 自动生成的 \`Source code\`。`,
    ''
  ].join('\n');
  await writeFile(releaseNotesPath, template, 'utf8');
}

const docsIndex = await readFile(docsIndexPath, 'utf8');
const linkLine = `- [v${nextVersion}](RELEASE_NOTES_v${nextVersion}.md)`;
if (!docsIndex.includes(linkLine)) {
  const updatedIndex = docsIndex.replace(
    /^## 发布说明\r?\n\r?\n/m,
    `## 发布说明\n\n${linkLine}\n`
  );
  await writeFile(docsIndexPath, updatedIndex, 'utf8');
}

console.log(`Version bumped to v${nextVersion} (${date}).`);
