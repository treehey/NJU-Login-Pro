import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(__filename), '..');
const read = relative => readFile(path.join(root, relative), 'utf8');

const [html, source, authPresentationSource] = await Promise.all([
  read('popup.html'),
  read('popup.js'),
  read('grab-auth-presentation.js')
]);

assert.match(html, /id="featureGuideBtn"/, 'The popup must expose a global feature guide.');
assert.match(html, /data-help-target="help-auth-login"/, 'Unified-auth login needs contextual help.');
assert.match(html, /data-help-target="help-auth-prewarm"/, 'Prewarm needs contextual help.');
assert.match(html, /data-help-target="help-course-login"/, 'Course-system login needs contextual help.');
assert.match(html, /data-help-target="help-course-names"/, 'Course-name matching needs contextual help.');
assert.match(html, /data-help-target="help-grab-interval"/, 'Refresh interval needs contextual help.');
assert.match(html, /无感登录/, 'The prewarm control should use plain user-facing language.');
assert.doesNotMatch(html, /提前准备统一认证|启动时预认证/, 'The popup should not expose implementation-oriented prewarm terminology.');
assert.match(html, /value="5000" selected/, 'Five seconds should be the visible default interval.');
assert.match(html, /data-value="1000"/, 'The popup should expose the tested one-second fast interval.');
assert.match(html, /data-value="2000"/, 'The popup should expose a two-second fast interval.');
assert.match(html, /id="grabIntervalCustom"[^>]*min="0\.1"[^>]*max="600"[^>]*step="0\.1"/, 'Advanced users need a bounded custom interval expressed in seconds.');
assert.match(source, /GRAB_INTERVAL_MIN_MS\s*=\s*100/, 'Custom intervals must keep the tested 100ms safety floor.');
assert.match(source, /Number\(els\.grabIntervalCustom\.value\) \* 1000/, 'The seconds-based custom interval must convert to internal milliseconds.');
assert.match(html, /id="grabSteps"/, 'Disconnected course monitoring needs a guided next step.');
const grabTabStart = html.indexOf('<div class="tab-panel" id="tab-grab"');
const divTokens = /<\/?div\b[^>]*>/g;
divTokens.lastIndex = grabTabStart;
let grabTabDepth = 0;
let grabTabEnd = -1;
for (let match = divTokens.exec(html); match; match = divTokens.exec(html)) {
  grabTabDepth += match[0].startsWith('</') ? -1 : 1;
  if (grabTabDepth === 0) {
    grabTabEnd = divTokens.lastIndex;
    break;
  }
}
assert.ok(grabTabStart >= 0 && grabTabEnd > grabTabStart, 'The course-monitoring tab must have balanced markup.');
const grabTabMarkup = html.slice(grabTabStart, grabTabEnd);
assert.match(grabTabMarkup, /id="grabStatus"/, 'Course-monitoring logs must stay inside the course-monitoring tab.');
assert.match(html, /id="exactTargets"/, 'The popup must list exact teaching-class targets.');
assert.match(html, /id="courseGroups"/, 'The popup must expose course-group and priority controls.');
assert.match(html, /id="grabPageEnhancementsEnabled"/, 'All course-page enhancements must be optional and reversible from the popup.');
assert.match(html, /id="importFavoriteCoursesBtn"/, 'The popup must expose favorite-course import without requiring page enhancements.');
assert.match(html, /只导入当前已加载的教学班/, 'Favorite import must explain its visible-page scope.');
assert.match(html, /教师、时间和校区均为包含匹配/, 'Keyword filters must explain their AND and missing-metadata behavior.');
assert.match(html, /安全恢复：/, 'The popup must explain safe auth recovery before it is needed.');
assert.match(html, /连续失效或入口不可用则转人工/, 'The popup must explain when auth recovery hands over to the user.');
assert.doesNotMatch(html, /断网或掉线会自动恢复任务，无需人工干预/, 'The popup must not promise recovery without manual handoff conditions.');
assert.match(html, /浏览器重启后不会自行恢复真实提交/, 'The popup must make the high-risk restart behavior explicit.');
assert.match(html, /不会自动退掉保底课程/, 'Course-group help must explain the no-auto-withdraw safety rule.');
const featureGuideStart = html.indexOf('<section class="feature-guide"');
const featureGuideEnd = html.indexOf('</section>', featureGuideStart);
const featureGuideMarkup = html.slice(featureGuideStart, featureGuideEnd);
assert.match(featureGuideMarkup, /它能帮你做什么？/, 'The feature overview should start from the user\'s question.');
assert.match(featureGuideMarkup, /自动登录、识别验证码/, 'The feature overview should explain the main benefit in plain language.');
assert.match(featureGuideMarkup, /确认真的选上后才提示成功/, 'The feature overview must explain verified success without implementation jargon.');
assert.match(featureGuideMarkup, /只保存在你的浏览器中/, 'The feature overview should explain local storage in plain language.');
assert.doesNotMatch(featureGuideMarkup, /明确边界|原生流程|二次验证|检查点/, 'The feature overview should avoid internal implementation language.');
assert.doesNotMatch(html, /无感秒登|任何校内系统|毫秒内自动捡漏/, 'The feature overview must not overpromise unsupported sites or selection speed.');
assert.match(html, /<script src="grab-task-model\.js"><\/script>\s*<script src="grab-auth-presentation\.js"><\/script>\s*<script src="popup\.js"><\/script>/, 'Shared grab presentation modules must load before the popup controller.');
assert.match(html, /tabindex="-1"/, 'Inactive tabs need a roving tabindex.');
assert.match(source, /ArrowLeft', 'ArrowRight', 'Home', 'End/, 'Tabs must support keyboard navigation.');
assert.match(source, /closeContextualHelp/, 'Only one contextual help panel should remain open.');
assert.match(source, /event\.key !== 'Escape'/, 'Help panels must close with Escape.');
assert.match(source, /nju_grab_interval \|\| '5000'/, 'Five seconds should be the stored fallback interval.');
assert.match(source, /initialTargetCount/, 'Grab progress must use the immutable initial target count.');
assert.match(source, /globalRetryAt/, 'Global course-grab backoff must be visible in the popup.');
assert.match(source, /PAUSED_STRUCTURE/, 'The popup must visibly explain a structure-paused monitor.');
assert.match(source, /retryingTargetCount/, 'Per-target course-grab backoff must be visible in the popup.');
assert.match(source, /GRAB_PAGE_ENHANCEMENTS_ENABLED_KEY/, 'The course-page enhancement preference must persist across reloads.');
assert.match(source, /data\[GRAB_PAGE_ENHANCEMENTS_ENABLED_KEY\] !== false/, 'Course-page enhancements should default on but respect an explicit opt-out.');
assert.match(source, /退避中/, 'The popup must explain a protected retry delay to the user.');
assert.match(source, /grabAuthPresentation\.present/, 'The popup must use the shared auth-recovery presentation model.');
assert.match(authPresentationSource, /PAUSED_AUTH/, 'The shared presentation model must recognize a paused auth-recovery task.');
assert.match(authPresentationSource, /MANUAL_REQUIRED/, 'The shared presentation model must expose manual takeover explicitly.');
assert.match(source, /authRecovery\?\.pending/, 'A task waiting for login must remain stoppable from the popup.');
assert.match(
  source,
  /const GRAB_ENTRY_URL = 'https:\/\/xk\.nju\.edu\.cn\/'/,
  'The popup must open the course-system entry so the site can initialize the current round.'
);
assert.doesNotMatch(
  source,
  /const GRAB_(?:ENTRY_)?URL = .*grablessons\.do/,
  'The popup must not bypass the course-round landing page with a hard-coded course URL.'
);
assert.match(
  source,
  /response\.state\.running \|\| response\.state\.authRecovery\?\.pending/,
  'The popup must prefer the tab that owns an active or login-recovering task.'
);
assert.match(source, /getConfiguredTargets/, 'The popup must start tasks from structured targets.');
assert.match(source, /taskConfig,/, 'The popup must send the canonical grouped task configuration to the page.');
assert.match(source, /updateCourseGroup/, 'The popup must persist course-group requirements.');
assert.match(source, /updateTargetPriority/, 'The popup must persist target priorities.');
assert.match(source, /updateTargetFilters/, 'The popup must persist keyword teacher, time, and campus filters.');
assert.match(source, /moveTargetToGroup/, 'The popup must support grouping fallback targets.');
assert.match(source, /TARGET_KIND\.TEACHING_CLASS/, 'The popup must distinguish exact teaching-class targets.');
const clearTargetsHandler = source.slice(
  source.indexOf("els.clearAllTargetsBtn?.addEventListener"),
  source.indexOf("els.grabBtn.addEventListener", source.indexOf("els.clearAllTargetsBtn?.addEventListener"))
);
assert.match(clearTargetsHandler, /addEventListener\('click', async/, 'Clearing all targets must await durable storage.');
assert.match(clearTargetsHandler, /await chrome\.storage\.local\.set/, 'Clearing all targets must persist before updating the popup.');
assert.ok(
  clearTargetsHandler.indexOf('await chrome.storage.local.set') < clearTargetsHandler.indexOf('grabTaskConfig = nextConfig'),
  'The popup must not show an empty target list before storage confirms the clear.'
);
assert.match(clearTargetsHandler, /清空失败：/, 'A failed clear must remain visible to the user instead of reporting success.');
const targetLabelSource = source.slice(
  source.indexOf('function createTargetLabelElement'),
  source.indexOf('function renderExactTargets')
);
assert.doesNotMatch(targetLabelSource, /\.innerHTML\s*=/, 'Course metadata labels must not interpolate external HTML.');
assert.match(targetLabelSource, /pill\.textContent\s*=\s*detail/, 'Course metadata labels must render each pill as text.');
class FakeElement {
  constructor() {
    this.className = '';
    this.textContent = '';
    this.children = [];
  }

  append(...children) {
    this.children.push(...children);
  }
}
const createTargetLabelElement = new Function(
  'document', 'grabTaskModel',
  `${targetLabelSource}; return createTargetLabelElement;`
)({ createElement: () => new FakeElement() }, { TARGET_KIND: { KEYWORD: 'KEYWORD' } });
const maliciousMetadata = '<img src=x onerror="globalThis.compromised=true">';
const renderedTarget = createTargetLabelElement({
  kind: 'TEACHING_CLASS',
  name: '安全测试课程',
  teacher: maliciousMetadata
});
const renderedPill = renderedTarget.children[1].children[0];
assert.equal(renderedPill.textContent, maliciousMetadata, 'Course metadata that looks like HTML must remain plain text.');
assert.equal(renderedPill.children.length, 0, 'Course metadata must not create nested HTML elements.');
assert.match(source, /action: 'importFavoriteCourses'/, 'Favorite import must go through the existing content-script seam.');
const applySnapshotSource = source.slice(
  source.indexOf('function applyGrabSnapshot'),
  source.indexOf('async function syncGrabStatus')
);
assert.doesNotMatch(
  applySnapshotSource,
  /courseNames\.value\s*=/,
  'Runtime snapshots must not rewrite the persisted target inputs.'
);
assert.match(
  source,
  /updateCourseCount\(\{ persist: false \}\)/,
  'Runtime snapshots must not overwrite the persisted course configuration.'
);
assert.match(
  source,
  /setIntervalValue\(state\.interval, \{ persist: false \}\)/,
  'Runtime snapshots must not rewrite the persisted polling interval.'
);
assert.match(html, /<link rel="stylesheet" href="popup\.css">/, 'Popup styles must be separated into popup.css.');
assert.match(html, /id="passSessionOnly"/, 'Popup must expose the session-only password option.');
assert.match(html, /id="clearCredentialsBtn"/, 'Popup must expose a one-click credential clearing button.');
assert.match(html, /id="grabSoundEnabled"/, 'Popup must expose the audio notification toggle.');
assert.match(html, /id="exportConfigBtn"/, 'Popup must expose configuration export.');
assert.match(html, /id="importConfigBtn"/, 'Popup must expose configuration import.');
assert.match(html, /id="themeToggleBtn"/, 'Popup must expose a light/dark/system theme toggle.');
assert.match(html, /id="testAuthSessionBtn"/, 'Popup must expose one-click auth session verification.');
assert.match(html, /id="authExcludedHostsInput"/, 'Popup must expose per-service auth exclusion settings.');
assert.match(html, /data-campus-url="https:\/\/lms\.nju\.edu\.cn\/"/, 'Popup must expose the current 智慧南雍 LMS shortcut.');
assert.doesNotMatch(html, /teaching\.applysquare\.com|教学立方/, 'Popup must not keep the retired 教学立方 shortcut.');
assert.match(html, /data-campus-url="https:\/\/ehall\.nju\.edu\.cn\/"/, 'Popup must expose official NJU campus quick-launch shortcuts.');
assert.match(html, /id="copyDiagnosticsBtn"/, 'Popup must expose sanitized diagnostics export.');
assert.match(source, /function parseTabHostname/, 'Popup must classify active tabs by hostname rather than URL substring.');

console.log('Popup help and accessibility contract verified.');
