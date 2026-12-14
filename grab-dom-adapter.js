// grab-dom-adapter.js - 选课页面 DOM 识别、课程行提取、候选构建、原生提交与结果弹窗处理。
const grabConstants = globalThis.NjuGrabConstants;
const grabModule = globalThis.NjuGrabEngine;
const grabTaskModel = globalThis.NjuGrabTaskModel;
const grabAuthPresentation = globalThis.NjuGrabAuthPresentation;
const grabVerificationModule = globalThis.NjuGrabVerificationEngine;
const grabScopeNavigator = globalThis.NjuGrabScopeNavigator;

const COURSE_ROW_SELECTOR = 'table tbody tr, .cv-tbody tr, .ant-table-tbody tr';
const FEEDBACK_SELECTOR = [
  '.cv-window',
  '.bh-dialog',
  '.cv-dialog',
  '.jqx-window',
  '.ant-modal',
  '[role="dialog"]',
  '.cv-toast',
  '.bh-message',
  '.ant-message-notice'
].join(',');
const GRAB_NETWORK_EVENT = 'nju-autograb-network-v1';
const GRAB_VOLUNTEER_ARM_EVENT = 'nju-autograb-volunteer-arm-v1';
const GRAB_NETWORK_PATH = Object.freeze({
  SUBMIT: '/elective/volunteer.do',
  STATUS: '/elective/studentstatus.do',
  QUERIES: Object.freeze([
    '/elective/programCourse.do',
    '/elective/publicCourse.do',
    '/elective/queryCourse.do',
    '/elective/queryfavorite.do'
  ])
});
const GRAB_NETWORK_PATHS = new Set([
  GRAB_NETWORK_PATH.SUBMIT,
  GRAB_NETWORK_PATH.STATUS,
  ...GRAB_NETWORK_PATH.QUERIES
]);
const COURSE_SCOPE_INFO = grabConstants?.COURSE_SCOPE_INFO || Object.freeze({
  ZY: Object.freeze({ label: '专业' }),
  GG: Object.freeze({ label: '公共' }),
  GG01: Object.freeze({ label: '公选课', parent: 'GG' }),
  GG02: Object.freeze({ label: '导学/研讨/通识', parent: 'GG' }),
  KZY: Object.freeze({ label: '跨专业' }),
  TX: Object.freeze({ label: '通修' }),
  TY: Object.freeze({ label: '体育' }),
  YD: Object.freeze({ label: '悦读' }),
  QB: Object.freeze({ label: '课表查询' }),
  SC: Object.freeze({ label: '收藏' })
});
const LEGACY_COURSE_SCOPE_ALIASES = grabConstants?.LEGACY_COURSE_SCOPE_ALIASES || Object.freeze({
  TCT1: 'ZY',
  TCT2: 'KZY',
  TCT3: 'GG01',
  TCT4: 'GG02',
  TCT5: 'TY'
});
const PUBLIC_COURSE_SCOPES = grabConstants?.PUBLIC_COURSE_SCOPES || new Set(['GG', 'GG01', 'GG02']);
const DEFERRED_REASON = grabConstants?.DEFERRED_REASON || Object.freeze({
  SCOPE_TEMPLATE_MISSING: 'SCOPE_TEMPLATE_MISSING',
  SCOPE_MISMATCH: 'SCOPE_MISMATCH',
  PUBLIC_COOLDOWN: 'PUBLIC_COOLDOWN',
  PUBLIC_BATCH_ROTATION: 'PUBLIC_BATCH_ROTATION',
  BATCH_ROTATION: 'BATCH_ROTATION'
});
const DOM_MATERIALIZATION_WAIT_MS = 800;
const DOM_MATERIALIZATION_POLL_MS = 80;

function normalizeCourseScope(scope) {
  if (grabConstants?.normalizeCourseScope) return grabConstants.normalizeCourseScope(scope);
  const normalized = String(scope || '').trim().toUpperCase();
  return LEGACY_COURSE_SCOPE_ALIASES[normalized] || normalized;
}

function normalizeDomAttemptResultForScope(scope, result) {
  if (!PUBLIC_COURSE_SCOPES.has(normalizeCourseScope(scope))
      || result?.outcome !== grabModule.OUTCOME.RATE_LIMITED) return result;
  return {
    ...result,
    outcome: grabModule.OUTCOME.AUTH_EXPIRED,
    message: '公共课选课触发访问限制，需要重新登录后恢复监控'
  };
}

function courseScopeLabel(scope) {
  if (grabConstants?.courseScopeLabel) return grabConstants.courseScopeLabel(scope, '对应分类');
  const normalized = normalizeCourseScope(scope);
  return COURSE_SCOPE_INFO[normalized]?.label || normalized || '对应分类';
}

function courseScopeNavigationPath(scope) {
  if (grabConstants?.courseScopeNavigationPath) return grabConstants.courseScopeNavigationPath(scope);
  const normalized = normalizeCourseScope(scope);
  if (!normalized) return [];
  const parent = COURSE_SCOPE_INFO[normalized]?.parent;
  return parent ? [parent, normalized] : [normalized];
}

// 统一当前页面分类查询入口，消除 .result-container 与 document.body 查询节点不一致的问题。
function getCurrentPageQueryScope() {
  return currentCourseQueryScope(
    document.querySelector?.('.result-container[data-teachingclasstype], [data-teachingclasstype].result-container')
      || document.body
  );
}
const grabSelectionVerifier = grabVerificationModule.createVerificationEngine({
  outcome: grabModule.OUTCOME,
  paths: {
    submit: GRAB_NETWORK_PATH.SUBMIT,
    status: GRAB_NETWORK_PATH.STATUS
  }
});

const grabNetworkMonitor = (() => {
  let sequence = 0;
  const events = [];

  document.addEventListener(GRAB_NETWORK_EVENT, event => {
    try {
      const detail = JSON.parse(String(event.detail || ''));
      if (!GRAB_NETWORK_PATHS.has(detail.path)) return;
      events.push({ ...detail, sequence: ++sequence });
      if (events.length > 50) events.shift();
    } catch {
      // Ignore malformed or unrelated page events.
    }
  });

  return Object.freeze({
    checkpoint: () => sequence,
    after: checkpoint => events.filter(event => event.sequence > checkpoint)
  });
})();

function createGrabAbortError() {
  const error = new Error('Grab operation aborted');
  error.name = 'AbortError';
  return error;
}

function throwIfGrabAborted(signal) {
  if (signal?.aborted) throw createGrabAbortError();
}

// This helper is also used by the click-captcha workflow later in this file.
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (!signal) {
      setTimeout(resolve, ms);
      return;
    }
    if (signal.aborted) {
      reject(createGrabAbortError());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createGrabAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function elementText(element) {
  // 优先读取零回流 textContent，避免在高频课程表扫描时反复触发 Chromium 同步布局计算。
  return String(element?.textContent || element?.innerText || '').trim();
}

function isVisibleGrabElement(element) {
  if (!element || !element.isConnected) return false;
  const style = globalThis.getComputedStyle ? getComputedStyle(element) : null;
  if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) return false;
  return element.offsetParent !== null || element.getClientRects?.().length > 0;
}

function normalizeCandidateIdentity(text) {
  return String(text || '')
    .replace(/(?:选择|退选|已选|已满|收藏|详情)/g, '')
    .replace(/\d+\s*\/\s*\d+/g, '#/#')
    .replace(/\s+/g, ' ')
    .trim();
}

function shortHash(value) {
  let hash = 2166136261;
  const text = String(value || '');
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

const TEACHING_CLASS_ID_ATTRIBUTES = Object.freeze([
  'data-tcid',
  'data-tc-id',
  'data-teaching-class-id',
  'data-teachingclassid',
  'data-jxb-id',
  'data-jxbid',
  'data-class-id',
  'data-classid'
]);
const TEACHING_CLASS_ID_SELECTOR = TEACHING_CLASS_ID_ATTRIBUTES.map(name => `[${name}]`).join(',');
const TEACHING_CLASS_DATASET_PATTERN = /(?:teaching.*class.*id|jxb.*id|class.*id)/i;

function extractTeachingClassId(row, choiceBtn) {
  const elements = [
    choiceBtn,
    row,
    row?.querySelector?.(TEACHING_CLASS_ID_SELECTOR),
    row?.closest?.(TEACHING_CLASS_ID_SELECTOR)
  ].filter(Boolean);
  for (const element of elements) {
    for (const name of TEACHING_CLASS_ID_ATTRIBUTES) {
      const value = element.getAttribute?.(name);
      if (value) return value;
    }
    for (const [key, value] of Object.entries(element.dataset || {})) {
      if (value && TEACHING_CLASS_DATASET_PATTERN.test(key)) return value;
    }
  }
  return '';
}

function extractCourseNumber(row, choiceBtn) {
  const elements = [
    choiceBtn,
    row,
    row?.querySelector?.('[data-number], [data-coursenumber]'),
    row?.closest?.('[data-coursenumber]'),
    row?.closest?.('.course-jxb-container')
  ].filter(Boolean);
  for (const element of elements) {
    const value = element.getAttribute?.('data-number') || element.getAttribute?.('data-coursenumber');
    if (value && value !== 'undefined' && value !== 'null') return value;
  }
  return '';
}

function currentTeachingClassType(choiceBtn) {
  const explicit = choiceBtn?.getAttribute?.('data-teachingclasstype');
  if (explicit && explicit !== 'undefined' && explicit !== 'null') return explicit;
  try {
    return sessionStorage.getItem('teachingClassTypeSecond')
      || sessionStorage.getItem('teachingClassType')
      || '';
  } catch {
    return '';
  }
}

function currentCourseQueryScope(element) {
  const container = element?.closest?.('[data-teachingclasstype]')
    || element?.closest?.('.result-container');
  const explicit = container?.getAttribute?.('data-teachingclasstype');
  if (explicit && explicit !== 'undefined' && explicit !== 'null') return explicit;
  try {
    return sessionStorage.getItem('teachingClassTypeSecond')
      || sessionStorage.getItem('teachingClassType')
      || '';
  } catch {
    return '';
  }
}

let cachedStudentInfoRaw = null;
let cachedElectiveBatchId = '';

function currentElectiveBatchId() {
  try {
    const raw = sessionStorage.getItem('studentInfo');
    if (!raw) {
      cachedStudentInfoRaw = null;
      cachedElectiveBatchId = '';
      return '';
    }
    // 仅在原始 studentInfo 变更时重新 JSON.parse，将全表扫描的解析复杂度从 O(N) 降至 O(1)。
    if (raw === cachedStudentInfoRaw) return cachedElectiveBatchId;
    const studentInfo = JSON.parse(raw);
    cachedStudentInfoRaw = raw;
    cachedElectiveBatchId = studentInfo?.electiveBatch?.code || '';
    return cachedElectiveBatchId;
  } catch {
    return '';
  }
}

function findChoiceButton(row) {
  return [...row.querySelectorAll('.cv-choice, .cv-btn, button, [role="button"]')].find(button => {
    const label = elementText(button);
    const disabled = button.disabled
      || button.classList?.contains('cv-disabled')
      || button.getAttribute?.('aria-disabled') === 'true';
    const favoriteAction = button.classList?.contains('cv-favorite')
      || button.classList?.contains('cv-delete-favorite');
    return !disabled && !favoriteAction && isVisibleGrabElement(button)
      && /(?:选择|选课|choose|select)/i.test(label)
      && label !== '退选' && label !== '已满';
  }) || null;
}

function rowHasSelectedMarker(row) {
  if (!row) return false;
  if (row.matches?.('.ischoosed, .is-choosed, .is-selected, .selected')) return true;
  const classNames = row.classList
    ? (typeof row.classList[Symbol.iterator] === 'function'
      ? [...row.classList]
      : String(row.className || '').split(/\s+/).filter(Boolean))
    : [];
  if (row.classes instanceof Set) classNames.push(...row.classes);
  if (classNames.some(name => /(?:choose|selected|choosed)/i.test(name))) return true;
  const marker = row.getAttribute?.('data-ischoose')
    || row.getAttribute?.('data-is-choose')
    || row.getAttribute?.('data-selected');
  return /^(?:1|true|yes|y)$/i.test(String(marker || '').trim());
}

function rowShowsSelected(row) {
  // 先短路判定行级属性与类名，避免已标记行无谓遍历全部子单元格与触发样式计算。
  if (rowHasSelectedMarker(row)) return true;
  const nodes = row?.querySelectorAll?.('.cv-choice, .cv-btn, button, [class*="status"], td, span') || [];
  for (const node of nodes) {
    const text = elementText(node);
    if ((text === '退选' || text === '已选') && isVisibleGrabElement(node)) return true;
  }
  return false;
}

function getCandidateStatus(row, choiceBtn) {
  const text = elementText(row);
  if (rowShowsSelected(row)) return grabModule.CANDIDATE_STATUS.SELECTED;
  if (/已满/.test(text)) return grabModule.CANDIDATE_STATUS.FULL;
  if (choiceBtn && !choiceBtn.disabled && isVisibleGrabElement(choiceBtn)) return grabModule.CANDIDATE_STATUS.AVAILABLE;
  return grabModule.CANDIDATE_STATUS.UNAVAILABLE;
}

function buildDomCandidate(row, target, order) {
  const normalizedTarget = grabTaskModel.normalizeTarget(target);
  const choiceBtn = findChoiceButton(row);
  const identity = normalizeCandidateIdentity(elementText(row));
  const teachingClassId = extractTeachingClassId(row, choiceBtn);
  const courseNumber = extractCourseNumber(row, choiceBtn);
  const teachingClassType = currentTeachingClassType(choiceBtn);
  const electiveBatchId = currentElectiveBatchId();
  const preciseKey = [electiveBatchId, teachingClassType, teachingClassId].filter(Boolean).join(':');
  const teacherElement = row.querySelector?.('.jxb-title, .jsmc, [data-field="JSXM"], [class*="teacher"]');
  const teacher = teacherElement?.getAttribute?.('title') || elementText(teacherElement);
  const time = firstMetadataText(row, ['.sjdd', '.sksj', '[data-field="SKSJ"]', '[class*="course-time"]']);
  const campus = firstMetadataText(row, ['.xq', '.xqmc', '[data-field="XQMC"]', '[class*="campus"]']);
  return {
    id: teachingClassId ? `class:${preciseKey || teachingClassId}` : `dom:${shortHash(`${normalizedTarget.targetId}|${identity}|${order}`)}`,
    teachingClassId: teachingClassId || null,
    teachingClassType: teachingClassType || null,
    electiveBatchId: electiveBatchId || null,
    courseNumber: courseNumber || null,
    teacher: teacher || null,
    time: time || null,
    campus: campus || null,
    target: normalizedTarget,
    targetId: normalizedTarget.targetId,
    label: [courseNumber, teacher, campus, time, teachingClassId].filter(Boolean).join(' · ') || identity.slice(0, 80),
    identity,
    order,
    row,
    choiceBtn,
    status: getCandidateStatus(row, choiceBtn)
  };
}

function getExpandedClassRows(row) {
  const candidates = [];
  const seen = new Set();
  const addCandidate = element => {
    if (!element || element === row || seen.has(element)) return;
    if (!element.querySelector?.('.cv-choice') && !/已满/.test(elementText(element)) && !rowShowsSelected(element)) return;
    seen.add(element);
    candidates.push(element);
  };

  const add = element => {
    if (!element) return;
    const classItems = element.matches?.('.jxb-item')
      ? [element]
      : [...(element.querySelectorAll?.('.jxb-item') || [])];
    if (classItems.length > 0) classItems.forEach(addCandidate);
    else addCandidate(element);
  };

  row.querySelectorAll([
    '.jxb-item',
    'tr',
    '[data-teaching-class-id]',
    '[data-jxbid]',
    '[class*="class-row"]',
    '[class*="expand-row"]',
    '[class*="child-row"]'
  ].join(',')).forEach(add);

  let next = row.nextElementSibling;
  while (next && candidates.length < 30) {
    if (next.matches?.('.course-tr') || next.querySelector?.([
      '.cv-zy-expand',
      '.cv-course-name',
      '.cv-kcmc',
      '[class*="course-name"]',
      '[data-course-id]',
      '[data-field="KCMC"]'
    ].join(','))) break;
    add(next);
    next = next.nextElementSibling;
  }
  return candidates;
}

function hasVisibleExpandedRow(rows) {
  return rows.some(row => isVisibleGrabElement(row)
    || [...row.querySelectorAll('.cv-choice')].some(isVisibleGrabElement));
}

async function ensureProfessionalRows(row, signal) {
  let classRows = getExpandedClassRows(row);
  if (classRows.length > 0 && hasVisibleExpandedRow(classRows)) return classRows;

  const expandBtn = row.querySelector('.cv-zy-expand');
  if (!expandBtn || !isVisibleGrabElement(expandBtn)) return classRows;
  throwIfGrabAborted(signal);
  expandBtn.click();

  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    await sleep(100, signal);
    classRows = getExpandedClassRows(row);
    if (classRows.length > 0 && hasVisibleExpandedRow(classRows)) return classRows;
  }
  return classRows;
}

function courseListFingerprint(root) {
  const rows = root.querySelectorAll?.(COURSE_ROW_SELECTOR) || [];
  return `${rows.length}|${String(root.textContent || '').replace(/\s+/g, ' ').trim()}`;
}

function hasVisibleCourseLoading() {
  return [...document.querySelectorAll('.loading, .cv-loading, .ant-spin-spinning, .bh-loading')]
    .some(isVisibleGrabElement);
}

async function refreshCourseList(signal) {
  throwIfGrabAborted(signal);
  const refreshBtn = document.querySelector('.cv-btn.refresh-btn')
    || [...document.querySelectorAll('button, .cv-btn')].find(element => elementText(element) === '刷新');
  if (!refreshBtn || !isVisibleGrabElement(refreshBtn)) return false;

  const tableRoot = document.querySelector('table, .cv-tbody, .ant-table-tbody') || document.body;
  const beforeFingerprint = courseListFingerprint(tableRoot);
  const networkCheckpoint = grabNetworkMonitor.checkpoint();
  const originalStyle = refreshBtn.getAttribute('style') || '';
  refreshBtn.style.cssText += ';outline:3px solid #634798 !important;opacity:0.6 !important;transition:none !important;';
  setTimeout(() => refreshBtn.setAttribute('style', originalStyle), 400);

  if (typeof MutationObserver === 'undefined') {
    refreshBtn.click();
    await sleep(800, signal);
    return courseListFingerprint(tableRoot) !== beforeFingerprint;
  }

  return new Promise((resolve, reject) => {
    let finished = false;
    let sawLoading = hasVisibleCourseLoading();
    let settleTimer = null;
    let timeoutTimer = null;
    let observer = null;
    const queryRequestCompleted = () => grabNetworkMonitor.after(networkCheckpoint).some(event => {
      const status = Number(event.status) || 0;
      return GRAB_NETWORK_PATH.QUERIES.includes(event.path) && status >= 200 && status < 400;
    });

    const cleanup = () => {
      observer?.disconnect();
      if (settleTimer) clearTimeout(settleTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      signal?.removeEventListener('abort', onAbort);
      document.removeEventListener(GRAB_NETWORK_EVENT, check);
    };
    const finish = changed => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve(changed);
    };
    const onAbort = () => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(createGrabAbortError());
    };
    const check = () => {
      if (signal?.aborted) {
        onAbort();
        return;
      }
      const loading = hasVisibleCourseLoading();
      if (loading) sawLoading = true;
      const fingerprintChanged = courseListFingerprint(tableRoot) !== beforeFingerprint;
      if ((fingerprintChanged || sawLoading || queryRequestCompleted()) && !loading) {
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = setTimeout(() => finish(fingerprintChanged), 80);
      }
    };

    observer = new MutationObserver(check);
    observer.observe(tableRoot, { childList: true, subtree: true, characterData: true, attributes: true });
    signal?.addEventListener('abort', onAbort, { once: true });
    document.addEventListener(GRAB_NETWORK_EVENT, check);
    timeoutTimer = setTimeout(() => finish(courseListFingerprint(tableRoot) !== beforeFingerprint), 1500);
    refreshBtn.click();
    check();
  });
}

async function scanDomCandidates(targets, context, options = {}) {
  const { signal } = context;
  if (options.query !== undefined) {
    const searchInput = document.querySelector('.search-input');
    if (searchInput) searchInput.value = String(options.query || '').slice(0, 300);
  }
  await refreshCourseList(signal);
  throwIfGrabAborted(signal);

  const normalizedTargets = grabTaskModel.normalizeTargets(targets);
  const expectedTeachingClassIds = new Set(
    (Array.isArray(options.expectedTeachingClassIds) ? options.expectedTeachingClassIds : [])
      .map(value => String(value || '').trim())
      .filter(Boolean)
  );
  const requestedWaitMs = Number(options.materializationWaitMs);
  const waitMs = expectedTeachingClassIds.size > 0
    ? Math.min(1500, Math.max(0, Number.isFinite(requestedWaitMs)
      ? requestedWaitMs
      : DOM_MATERIALIZATION_WAIT_MS))
    : 0;
  const deadline = Date.now() + waitMs;

  const collectCandidates = async () => {
    const rows = [...document.querySelectorAll(COURSE_ROW_SELECTOR)];
    const result = new Map(normalizedTargets.map(target => [target.targetId, []]));
    const seenRows = new Map(normalizedTargets.map(target => [target.targetId, new Set()]));
    const seenCandidateIds = new Map(normalizedTargets.map(target => [target.targetId, new Set()]));
    const expandedRows = new Map();
    let order = 0;

    const addCandidate = (target, row) => {
      if (!row || seenRows.get(target.targetId).has(row)) return;
      const candidate = buildDomCandidate(row, target, order++);
      if (!grabTaskModel.targetAcceptsCandidate(target, candidate)) return;
      if (seenCandidateIds.get(target.targetId).has(candidate.id)) return;
      seenRows.get(target.targetId).add(row);
      seenCandidateIds.get(target.targetId).add(candidate.id);
      result.get(target.targetId).push(candidate);
    };

    for (const row of rows) {
      const text = elementText(row);
      const courseNumber = extractCourseNumber(row, findChoiceButton(row));
      const matchedTargets = normalizedTargets.filter(target => grabTaskModel.targetMatchesCourse(target, {
        text,
        courseNumber
      }));
      if (matchedTargets.length === 0) continue;

      const expandBtn = row.querySelector('.cv-zy-expand');
      if (expandBtn) {
        let promise = expandedRows.get(row);
        if (!promise) {
          promise = ensureProfessionalRows(row, signal);
          expandedRows.set(row, promise);
        }
        const classRows = await promise;
        for (const target of matchedTargets) {
          if (classRows.length === 0) addCandidate(target, row);
          else classRows.forEach(classRow => addCandidate(target, classRow));
        }
        continue;
      }

      if (findChoiceButton(row) || /已满/.test(text) || rowShowsSelected(row)) {
        matchedTargets.forEach(target => addCandidate(target, row));
      }
    }
    return { result, rowCount: rows.length };
  };

  const hasExpectedActionableCandidate = result => {
    const candidates = [...result.values()].flat();
    return [...expectedTeachingClassIds].some(teachingClassId => candidates.some(candidate => {
      if (String(candidate.teachingClassId || '') !== teachingClassId) return false;
      return candidate.status === grabModule.CANDIDATE_STATUS.SELECTED
        || (candidate.status === grabModule.CANDIDATE_STATUS.AVAILABLE
          && candidate.choiceBtn
          && isVisibleGrabElement(candidate.choiceBtn));
    }));
  };

  let collected = await collectCandidates();
  while (expectedTeachingClassIds.size > 0
    && !hasExpectedActionableCandidate(collected.result)
    && Date.now() < deadline) {
    const remainingMs = deadline - Date.now();
    await sleep(Math.min(DOM_MATERIALIZATION_POLL_MS, remainingMs), signal);
    throwIfGrabAborted(signal);
    collected = await collectCandidates();
  }

  if (collected.rowCount === 0) {
    const error = new Error('未发现课程列表，请确认已打开选课页面');
    error.outcome = grabModule.OUTCOME.STRUCTURE_ERROR;
    throw error;
  }
  return collected.result;
}

function visibleConfirmButtons() {
  return [...document.querySelectorAll('.cv-sure.cvBtnFlag, .cv-sure, [role="dialog"] .cvBtnFlag, .cvBtnFlag')]
    .filter(button => {
      if (!isVisibleGrabElement(button) || button.disabled) return false;
      const text = elementText(button);
      return button.classList.contains('cv-sure') || /确认|确定|是/.test(text);
    });
}

function visibleFeedbackElements() {
  return [...document.querySelectorAll(FEEDBACK_SELECTOR)]
    .filter(isVisibleGrabElement);
}

function visibleFeedbackTexts(elements = visibleFeedbackElements()) {
  const result = new Set();
  elements.forEach(element => {
    const text = elementText(element).replace(/\s+/g, ' ').trim();
    if (text && text.length <= 500) result.add(text);
  });
  return result;
}

function newFeedbackText(baseline) {
  return [...visibleFeedbackTexts()].filter(text => !baseline.has(text)).join('；');
}

function selectionObservationAfter(candidate, checkpoint, observation = {}) {
  return grabSelectionVerifier.evaluate({
    candidate,
    domSelected: Boolean(observation.domSelected),
    domMessage: observation.domMessage,
    feedbackText: observation.feedbackText,
    networkEvents: grabNetworkMonitor.after(checkpoint)
  });
}

function setVolunteerSubmissionArm(candidate, action) {
  try {
    document.dispatchEvent(new CustomEvent(GRAB_VOLUNTEER_ARM_EVENT, {
      detail: JSON.stringify({
        action,
        ...(action === 'arm' && candidate?.teachingClassId
          ? { teachingClassId: String(candidate.teachingClassId).slice(0, 300) }
          : {})
      })
    }));
  } catch {
    // The bridge is optional observability. A missing bridge must not change
    // the page's native click path.
  }
}

function clickWithVolunteerSubmissionArm(candidate, click) {
  setVolunteerSubmissionArm(candidate, 'arm');
  try {
    return click();
  } finally {
    // Only a volunteer request issued synchronously from this native click may
    // consume the arm. Always clear it, including when the page handler throws.
    setVolunteerSubmissionArm(candidate, 'clear');
  }
}

function candidateIsSelected(candidate) {
  if (candidate.row?.isConnected && rowShowsSelected(candidate.row)) {
    if (!candidate.teachingClassId
      || extractTeachingClassId(candidate.row, candidate.row.querySelector?.('.cv-choice, .cv-delete-select')) === candidate.teachingClassId) return true;
  }

  if (candidate.teachingClassId) {
    const exactIdElements = [...document.querySelectorAll('[data-tcid], [data-teachingclassid], [data-teaching-class-id], [data-jxbid]')]
      .filter(element => extractTeachingClassId(element, element) === candidate.teachingClassId);
    for (const element of exactIdElements) {
      const candidateNode = element.closest?.('.jxb-item, tr, [data-teaching-class-id], [data-jxbid]') || element;
      if (rowShowsSelected(candidateNode)) return true;
    }
    return false;
  }

  const rows = [...document.querySelectorAll(COURSE_ROW_SELECTOR)];
  for (const row of rows) {
    if (!rowShowsSelected(row)) continue;
    if (candidate.identity
      && normalizeCandidateIdentity(elementText(row)) === candidate.identity) return true;
  }
  return false;
}

async function waitForConfirmOrImmediateResult(candidate, baselineButtons, baselineFeedback, networkCheckpoint, signal) {
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    throwIfGrabAborted(signal);
    if (candidateIsSelected(candidate)) return { kind: 'selected' };
    const confirmBtn = visibleConfirmButtons().find(button => !baselineButtons.has(button));
    if (confirmBtn) return { kind: 'confirm', button: confirmBtn };
    const feedback = newFeedbackText(baselineFeedback);
    const observed = selectionObservationAfter(candidate, networkCheckpoint, { feedbackText: feedback });
    if (observed) return { kind: 'outcome', ...observed };
    await sleep(100, signal);
  }
  return { kind: 'none' };
}

async function waitForSelectionOutcome(candidate, baselineFeedback, networkCheckpoint, signal) {
  // The school's own page polls studentstatus.do once per second, at most ten times.
  const deadline = Date.now() + 11500;
  while (Date.now() < deadline) {
    throwIfGrabAborted(signal);
    if (candidateIsSelected(candidate)) {
      return selectionObservationAfter(candidate, networkCheckpoint, { domSelected: true });
    }
    const feedback = newFeedbackText(baselineFeedback);
    const observed = selectionObservationAfter(candidate, networkCheckpoint, { feedbackText: feedback });
    if (observed) return observed;
    await sleep(150, signal);
  }
  return null;
}

function resultDialogForOutcome(result, baselineElements) {
  const expectedOutcome = result?.outcome;
  return visibleFeedbackElements().find(element => {
    if (baselineElements.has(element)) return false;
    const text = elementText(element).replace(/\s+/g, ' ').trim();
    if (!text) return false;
    if (expectedOutcome === grabModule.OUTCOME.SUCCESS) {
      return element.classList?.contains('cv-success')
        || /(?:选课|课程).{0,16}成功|成功.{0,16}(?:选课|课程)/.test(text);
    }
    return element.classList?.contains('cv-error')
      || grabSelectionVerifier.evaluate({ feedbackText: text })?.outcome === expectedOutcome;
  });
}

function resultDialogDismissButton(dialog) {
  if (!dialog) return null;
  return [...dialog.querySelectorAll('.cv-sure.cvBtnFlag, .cv-sure, .cvBtnFlag, button, [role="button"]')]
    .find(button => {
      return isVisibleGrabElement(button)
        && !button.disabled
        && /确认|确定|关闭|知道了/.test(elementText(button));
    }) || null;
}

async function dismissSelectionResultDialog(result, baselineElements, signal) {
  if (!result?.outcome || [
    grabModule.OUTCOME.AUTH_EXPIRED,
    grabModule.OUTCOME.CAPTCHA_REQUIRED,
    grabModule.OUTCOME.NETWORK_ERROR
  ].includes(result.outcome)) return false;

  const tryDismiss = () => {
    const button = resultDialogDismissButton(resultDialogForOutcome(result, baselineElements));
    if (!button) return false;
    button.click();
    return true;
  };
  if (tryDismiss()) return true;

  // The school's XHR result can arrive before its result dialog is rendered.
  // Keep the submission flow here until that late dialog has had time to appear,
  // otherwise its overlay can block every later course attempt.
  const deadline = Date.now() + 800;
  while (Date.now() < deadline) {
    throwIfGrabAborted(signal);
    if (tryDismiss()) return true;
    await sleep(50, signal);
  }
  return false;
}

async function finalizeDomAttemptResult(result, baselineElements, signal) {
  await dismissSelectionResultDialog(result, baselineElements, signal);
  return result;
}

async function attemptDomCandidate(candidate, context) {
  const { signal } = context;
  throwIfGrabAborted(signal);
  if (!candidate.choiceBtn || !isVisibleGrabElement(candidate.choiceBtn) || candidate.choiceBtn.disabled) {
    return {
      outcome: grabModule.OUTCOME.REJECTED,
      message: '选择按钮已失效，课程列表可能已刷新',
      retryOtherCandidate: true
    };
  }

  const baselineButtons = new Set(visibleConfirmButtons());
  const baselineFeedbackElements = new Set(visibleFeedbackElements());
  const baselineFeedback = visibleFeedbackTexts([...baselineFeedbackElements]);
  const networkCheckpoint = grabNetworkMonitor.checkpoint();
  clickWithVolunteerSubmissionArm(candidate, () => candidate.choiceBtn.click());

  try {
    const immediate = await waitForConfirmOrImmediateResult(candidate, baselineButtons, baselineFeedback, networkCheckpoint, signal);
    if (immediate.kind === 'selected') {
      return finalizeDomAttemptResult(
        selectionObservationAfter(candidate, networkCheckpoint, { domSelected: true }),
        baselineFeedbackElements,
        signal
      );
    }
    if (immediate.kind === 'outcome') {
      return finalizeDomAttemptResult({
        outcome: immediate.outcome,
        message: immediate.message,
        retryOtherCandidate: typeof immediate.retryOtherCandidate === 'boolean'
          ? immediate.retryOtherCandidate
          : undefined
      }, baselineFeedbackElements, signal);
    }
    if (immediate.kind === 'confirm') {
      throwIfGrabAborted(signal);
      clickWithVolunteerSubmissionArm(candidate, () => immediate.button.click());
    }

    const observed = await waitForSelectionOutcome(candidate, baselineFeedback, networkCheckpoint, signal);
    if (observed) return finalizeDomAttemptResult(observed, baselineFeedbackElements, signal);

  // A fresh list is required before DOM state can be used as a success proof.
    await refreshCourseList(signal);
    await sleep(200, signal);
    if (candidateIsSelected(candidate)) {
      return finalizeDomAttemptResult(
        selectionObservationAfter(candidate, networkCheckpoint, {
          domSelected: true,
          domMessage: '刷新后已确认该教学班为已选'
        }),
        baselineFeedbackElements,
        signal
      );
    }

    const feedback = newFeedbackText(baselineFeedback);
    const classified = grabSelectionVerifier.evaluate({ candidate, feedbackText: feedback });
    if (classified) {
      return finalizeDomAttemptResult(classified, baselineFeedbackElements, signal);
    }
    return {
      outcome: grabModule.OUTCOME.UNKNOWN_COMMIT,
      message: immediate.kind === 'confirm'
        ? '确认已点击，但未得到可验证的服务端结果'
        : '选择已点击，但未得到可验证的服务端结果',
      retryOtherCandidate: false
    };
  } finally {
    setVolunteerSubmissionArm(candidate, 'clear');
  }
}


function isGrabLoginPage() {
  const loginDiv = document.getElementById('loginDiv');
  const loginBtn = document.getElementById('studentLoginBtn');
  return Boolean((loginDiv && isVisibleGrabElement(loginDiv))
    || (loginBtn && isVisibleGrabElement(loginBtn)));
}

function isGrabPreCoursePage() {
  return Boolean(document.getElementById?.('courseBtn')
    && document.getElementById?.('cvStageAxis')
    && document.getElementById?.('stundentinfoDiv'));
}

function isGrabRoundSelectionPage() {
  const pathname = String(globalThis.location?.pathname || '');
  if (pathname !== '/' && !/\/index\.do$/i.test(pathname)) return false;
  const table = document.querySelector?.('.electiveBatch-list-table');
  const body = document.querySelector?.('.electiveBatch-body');
  return Boolean(table && body && isVisibleGrabElement(table));
}

function isGrabAuthenticatedPage() {
  return isGrabRoundSelectionPage() || isGrabPreCoursePage() || isGrabCoursePage();
}


function isGrabCoursePage() {
  return /\/grablessons\.do$/i.test(String(globalThis.location?.pathname || ''))
    || Boolean(document.querySelector('.result-container, .course-list, .refresh-btn'));
}


globalThis.NjuGrabDomAdapter = Object.freeze({
  normalizeCourseScope,
  courseScopeLabel,
  courseScopeNavigationPath,
  normalizeDomAttemptResultForScope,
  getCurrentPageQueryScope,
  currentCourseQueryScope,
  currentTeachingClassType,
  currentElectiveBatchId,
  isVisibleGrabElement,
  isGrabLoginPage,
  isGrabPreCoursePage,
  isGrabRoundSelectionPage,
  isGrabCoursePage,
  isGrabAuthenticatedPage,
  scanDomCandidates,
  attemptDomCandidate,
  refreshCourseList,
  grabSelectionVerifier,
  grabNetworkMonitor
});
