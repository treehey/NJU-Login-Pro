// grab-recovery-coordinator.js - 抢课任务会话检查点、标签页租约、登录失效跨页自动恢复与引擎生命周期装配。

function sendGrabRuntimeMessage(message) {
  try {
    const pending = chrome.runtime.sendMessage(message);
    if (pending?.catch) pending.catch(() => {});
  } catch (error) {
    // Popup is normally closed; no listener is expected.
  }
}

function unavailableGrabSnapshot(message) {
  return {
    running: false,
    phase: 'FAILED',
    configuredGroups: [],
    configuredTargets: [],
    configuredCourseNames: [],
    remainingTargets: [],
    remainingCourseNames: [],
    courseNames: [],
    initialTargetCount: 0,
    totalGroups: 0,
    completedGroups: 0,
    completedGroupIds: [],
    interval: 3000,
    round: 0,
    globalRetryAt: 0,
    nextRetryAt: 0,
    retryingTargetCount: 0,
    lastScan: null,
    successTargets: [],
    successCourses: [],
    skippedTargetIds: [],
    groupStates: {},
    targetStates: {},
    log: message ? [message] : []
  };
}

const GRAB_TASK_RUNTIME_SAVE = 'grabTaskRuntimeSave';
const GRAB_TASK_RUNTIME_GET = 'grabTaskRuntimeGet';
const GRAB_AUTH_LOGIN_URL = 'https://xk.nju.edu.cn/';
const GRAB_AUTH_RECOVERY_MAX_ATTEMPTS = 3;
const GRAB_AUTH_RECOVERY_WINDOW_MS = 10 * 60 * 1000;
const GRAB_PRE_COURSE_ENTRY_WAIT_MS = 8000;
const GRAB_AUTH_LOGIN_ATTEMPT_KEY = 'nju_grab_auth_login_attempt';
const GRAB_AUTH_LOGIN_TIMEOUT_MS = 60000;
let activeGrabTaskId = '';
let activeGrabTaskRevision = 0;
let activeGrabTaskNeedsClaim = false;
let grabTaskPersistTimer = null;
let pendingGrabTaskSnapshot = null;
let grabLifecycleCommandVersion = 0;
let grabAuthRecovery = null;
let pausedGrabTaskSnapshot = null;
let grabAuthResumeRound = 0;
let grabAuthRecoveryWatchCancel = null;

function createGrabTaskId() {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  } catch {
    // Fall through to a local, non-secret identifier.
  }
  return `grab-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function sendGrabTaskRuntime(snapshot) {
  if (!activeGrabTaskId || !snapshot) return Promise.resolve(null);
  const taskId = activeGrabTaskId;
  const claim = activeGrabTaskNeedsClaim;
  const revision = ++activeGrabTaskRevision;
  try {
    const pending = chrome.runtime.sendMessage({
      action: GRAB_TASK_RUNTIME_SAVE,
      taskId,
      revision,
      claim,
      snapshot
    });
    if (pending?.then) {
      return pending.then(response => {
        if (response?.ok && activeGrabTaskId === taskId) activeGrabTaskNeedsClaim = false;
        return response;
      }).catch(() => null);
    }
    return Promise.resolve(null);
  } catch {
    // A later state update will retry while the page keeps running.
    return Promise.resolve(null);
  }
}

function normalizeGrabAuthRecovery(value) {
  if (!value || typeof value !== 'object') return null;
  const returnPath = /^\/xsxkapp\/.+\/grablessons\.do$/i.test(String(value.returnPath || ''))
    && !String(value.returnPath).includes('..')
    ? String(value.returnPath).slice(0, 500)
    : '';
  return {
    pending: Boolean(value.pending),
    stage: ['WAITING_LOGIN', 'RETURNING', 'SELECTING_ROUND', 'ENTERING_COURSE', 'VERIFYING', 'MANUAL_REQUIRED'].includes(value.stage)
      ? value.stage
      : 'WAITING_LOGIN',
    attempts: Math.min(GRAB_AUTH_RECOVERY_MAX_ATTEMPTS + 1, Math.max(0, Math.floor(Number(value.attempts) || 0))),
    startedAt: Math.max(0, Number(value.startedAt) || 0),
    electiveBatchCode: String(value.electiveBatchCode || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200),
    returnPath,
    lastMessage: String(value.lastMessage || '').slice(0, 500)
  };
}

function withGrabAuthRecovery(snapshot) {
  if (!snapshot || !grabAuthRecovery) return snapshot;
  return { ...snapshot, authRecovery: { ...grabAuthRecovery } };
}


function boundedGrabElectiveBatchCode(value) {
  return String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);
}

function currentGrabElectiveBatchCode(snapshot = null) {
  for (const key of ['currentBatch', 'studentInfo']) {
    try {
      const value = JSON.parse(sessionStorage.getItem(key) || 'null');
      const code = boundedGrabElectiveBatchCode(
        key === 'studentInfo' ? value?.electiveBatch?.code : value?.code
      );
      if (code) return code;
    } catch {
      // Fall through to the persisted task target identity.
    }
  }
  const codes = [...new Set((snapshot?.configuredTargets || [])
    .map(target => boundedGrabElectiveBatchCode(target?.electiveBatchId))
    .filter(Boolean))];
  return codes.length === 1 ? codes[0] : '';
}

function currentGrabPreCourseButton() {
  if (!isGrabPreCoursePage()) return null;
  const button = document.getElementById?.('courseBtn');
  const batchReady = String(button?.getAttribute?.('title') || '').trim().length > 0;
  const enabled = button?.isConnected !== false
    && button?.disabled !== true
    && button?.getAttribute?.('aria-disabled') !== 'true';
  return batchReady && enabled && typeof button?.click === 'function' ? button : null;
}

function cancelGrabAuthRecoveryWatch() {
  if (typeof grabAuthRecoveryWatchCancel === 'function') grabAuthRecoveryWatchCancel();
  grabAuthRecoveryWatchCancel = null;
}

async function waitForGrabPreCourseButton() {
  const deadline = Date.now() + GRAB_PRE_COURSE_ENTRY_WAIT_MS;
  do {
    const button = currentGrabPreCourseButton();
    if (button) return button;
    if (!isGrabPreCoursePage()) return null;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  return null;
}

function currentGrabCourseReturnPath() {
  const path = String(location.pathname || '');
  return /^\/xsxkapp\/.+\/grablessons\.do$/i.test(path) && !path.includes('..') ? path : '';
}

function navigateForGrabAuthRecovery(url) {
  try {
    if (typeof location.assign === 'function') location.assign(url);
    else location.href = url;
    return true;
  } catch {
    return false;
  }
}

function persistGrabTaskSnapshot(snapshot, options = {}) {
  if (!activeGrabTaskId || !snapshot) return;
  const storedSnapshot = withGrabAuthRecovery(snapshot);
  pendingGrabTaskSnapshot = storedSnapshot;
  const targetStates = Object.values(storedSnapshot.targetStates || {});
  const criticalTransition = activeGrabTaskNeedsClaim
    || !snapshot.running
    || targetStates.some(state => ['SUBMITTING', 'VERIFYING', 'RETRY'].includes(state.phase));
  if (options.immediate === true || criticalTransition) {
    if (grabTaskPersistTimer) clearTimeout(grabTaskPersistTimer);
    grabTaskPersistTimer = null;
    const latest = pendingGrabTaskSnapshot;
    pendingGrabTaskSnapshot = null;
    sendGrabTaskRuntime(latest);
    return;
  }
  if (grabTaskPersistTimer) return;
  grabTaskPersistTimer = setTimeout(() => {
    grabTaskPersistTimer = null;
    const latest = pendingGrabTaskSnapshot;
    pendingGrabTaskSnapshot = null;
    sendGrabTaskRuntime(latest);
  }, 100);
}


function exposeGrabState(state) {
  if (pausedGrabTaskSnapshot && !state?.running) return pausedGrabTaskSnapshot;
  return withGrabAuthRecovery(state);
}

function handleGrabEngineState(state) {
  const recoveryVerified = grabAuthRecovery?.stage === 'VERIFYING'
    && state?.running
    && state.phase === 'RUNNING'
    && !state.inFlight
    && Number(state.round) > grabAuthResumeRound;
  if (recoveryVerified) {
    grabAuthRecovery = null;
    pausedGrabTaskSnapshot = null;
    grabAuthResumeRound = 0;
    sendGrabRuntimeMessage({
      action: 'grabLog',
      message: '🔓 选课登录已恢复，任务已重新验证并继续监控',
      state
    });
  }
  updateGrabPageStatus(exposeGrabState(state));
  persistGrabTaskSnapshot(state);
}

async function beginGrabAuthRecovery(state, options = {}) {
  cancelGrabAuthRecoveryWatch();
  const taskId = activeGrabTaskId;
  const currentTime = Date.now();
  const previous = normalizeGrabAuthRecovery(grabAuthRecovery || state?.authRecovery);
  const withinRecoveryWindow = previous?.startedAt
    && currentTime - previous.startedAt <= GRAB_AUTH_RECOVERY_WINDOW_MS;
  const attempts = Math.min(
    GRAB_AUTH_RECOVERY_MAX_ATTEMPTS + 1,
    (withinRecoveryWindow ? previous.attempts : 0) + 1
  );
  const manualRequired = attempts > GRAB_AUTH_RECOVERY_MAX_ATTEMPTS;
  const returnPath = previous?.returnPath
    || currentGrabCourseReturnPath()
    || '/xsxkapp/sys/xsxkapp/*default/grablessons.do';
  grabAuthRecovery = {
    pending: true,
    stage: manualRequired ? 'MANUAL_REQUIRED' : 'WAITING_LOGIN',
    attempts,
    startedAt: withinRecoveryWindow ? previous.startedAt : currentTime,
    electiveBatchCode: previous?.electiveBatchCode || currentGrabElectiveBatchCode(state),
    returnPath,
    lastMessage: manualRequired
      ? '登录状态连续失效，已停止自动跳转，请手动完成选课登录'
      : '登录状态已失效，正在转到选课登录页'
  };
  pausedGrabTaskSnapshot = withGrabAuthRecovery(state);
  sendGrabRuntimeMessage({ action: 'grabStopped', state: pausedGrabTaskSnapshot });

  const response = await sendGrabTaskRuntime(pausedGrabTaskSnapshot);
  if (activeGrabTaskId !== taskId || !grabAuthRecovery?.pending) return;
  if (!response?.ok) {
    grabAuthRecovery.stage = 'MANUAL_REQUIRED';
    grabAuthRecovery.lastMessage = '无法保存登录恢复检查点，任务保持暂停，请手动登录后重新启动';
    pausedGrabTaskSnapshot = withGrabAuthRecovery(state);
    sendGrabRuntimeMessage({ action: 'grabStopped', state: pausedGrabTaskSnapshot });
    return;
  }
  if (manualRequired || options.preserveCurrentPage === true || isGrabLoginPage()) return;
  if (!navigateForGrabAuthRecovery(GRAB_AUTH_LOGIN_URL)) {
    grabAuthRecovery.stage = 'MANUAL_REQUIRED';
    grabAuthRecovery.lastMessage = '无法打开选课登录页，请手动完成登录';
    pausedGrabTaskSnapshot = withGrabAuthRecovery(state);
    sendGrabRuntimeMessage({ action: 'grabStopped', state: pausedGrabTaskSnapshot });
  }
}

async function routeGrabAuthRecoveryToPreCoursePage(savedSnapshot) {
  if (['RETURNING', 'SELECTING_ROUND', 'ENTERING_COURSE'].includes(grabAuthRecovery?.stage)
    || (location.origin === new URL(GRAB_AUTH_LOGIN_URL).origin && String(location.pathname || '/') === '/')) {
    await requireManualGrabAuthRecovery(savedSnapshot, '登录完成后未识别到选课轮次入口，请手动进入当前选课轮次');
    return;
  }
  grabAuthRecovery.stage = 'RETURNING';
  grabAuthRecovery.lastMessage = '选课登录已完成，正在打开选课轮次预备页';
  pausedGrabTaskSnapshot = withGrabAuthRecovery(savedSnapshot);
  const response = await sendGrabTaskRuntime(pausedGrabTaskSnapshot);
  if (!response?.ok || !grabAuthRecovery?.pending) return;
  if (!navigateForGrabAuthRecovery(GRAB_AUTH_LOGIN_URL)) {
    await requireManualGrabAuthRecovery(savedSnapshot, '无法打开选课轮次预备页，请手动进入当前选课轮次');
  }
}

function readGrabRoundChoice(choice) {
  try {
    const value = JSON.parse(choice?.getAttribute?.('data-value') || 'null');
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

async function selectGrabAuthRecoveryRound(savedSnapshot) {
  if (!grabAuthRecovery) return;
  if (grabAuthRecovery.stage === 'SELECTING_ROUND') return;
  const expectedCode = boundedGrabElectiveBatchCode(grabAuthRecovery.electiveBatchCode);
  if (!expectedCode) {
    await requireManualGrabAuthRecovery(savedSnapshot, '无法确认原监控轮次，请手动选择后继续');
    return;
  }
  const choices = Array.from(document.querySelectorAll?.('.cv-electiveBatch-select') || []);
  const choice = choices.find(item => boundedGrabElectiveBatchCode(readGrabRoundChoice(item)?.code) === expectedCode);
  const choiceValue = readGrabRoundChoice(choice);
  if (!choice || String(choiceValue?.canSelect || '') !== '1') {
    await requireManualGrabAuthRecovery(savedSnapshot, '原监控轮次当前不可选择，请手动确认轮次');
    return;
  }
  const table = document.querySelector?.('.electiveBatch-list-table');
  const dialog = table?.closest?.('.jqx-window');
  const confirmButton = dialog?.querySelector?.('#buttons .bh-btn-primary');
  if (!confirmButton || confirmButton.disabled || !isVisibleGrabElement(confirmButton)) {
    await requireManualGrabAuthRecovery(savedSnapshot, '轮次确认按钮尚不可用，请手动选择原监控轮次');
    return;
  }

  const taskId = activeGrabTaskId;
  const commandVersion = grabLifecycleCommandVersion;
  grabAuthRecovery.stage = 'SELECTING_ROUND';
  grabAuthRecovery.lastMessage = '已找到原监控轮次，正在确认并恢复任务';
  pausedGrabTaskSnapshot = withGrabAuthRecovery(savedSnapshot);
  sendGrabRuntimeMessage({ action: 'grabStopped', state: pausedGrabTaskSnapshot });
  const response = await sendGrabTaskRuntime(pausedGrabTaskSnapshot);
  if (!response?.ok || activeGrabTaskId !== taskId || commandVersion !== grabLifecycleCommandVersion
    || !grabAuthRecovery?.pending) return;

  try {
    choice.click();
    if (!choice.checked || boundedGrabElectiveBatchCode(readGrabRoundChoice(choice)?.code) !== expectedCode) {
      throw new Error('round choice changed');
    }
    confirmButton.click();
  } catch {
    await requireManualGrabAuthRecovery(savedSnapshot, '无法自动确认原监控轮次，请手动选择');
  }
}

async function requireManualGrabAuthRecovery(savedSnapshot, message) {
  if (!grabAuthRecovery) return;
  grabAuthRecovery.stage = 'MANUAL_REQUIRED';
  grabAuthRecovery.lastMessage = message;
  pausedGrabTaskSnapshot = withGrabAuthRecovery(savedSnapshot);
  sendGrabRuntimeMessage({ action: 'grabStopped', state: pausedGrabTaskSnapshot });
  await sendGrabTaskRuntime(pausedGrabTaskSnapshot);
}

async function continueGrabAuthRecoveryFromPage(savedSnapshot, taskId, commandVersion) {
  if (activeGrabTaskId !== taskId
    || commandVersion !== grabLifecycleCommandVersion
    || !grabAuthRecovery?.pending) return;
  const checkpoint = pausedGrabTaskSnapshot || savedSnapshot;
  if (grabAuthRecovery.stage === 'MANUAL_REQUIRED' && !isGrabCoursePage()) return;
  if (isGrabRoundSelectionPage()) {
    await selectGrabAuthRecoveryRound(checkpoint);
    return;
  }
  if (isGrabPreCoursePage()) {
    if (grabAuthRecovery.stage === 'ENTERING_COURSE') return;
    await enterGrabCourseFromPrePage(checkpoint);
    return;
  }
  if (!isGrabCoursePage()) {
    if (String(location.pathname || '/') === '/') return;
    await routeGrabAuthRecoveryToPreCoursePage(checkpoint);
    return;
  }

  cancelGrabAuthRecoveryWatch();
  grabAuthRecovery = {
    ...grabAuthRecovery,
    pending: false,
    stage: 'VERIFYING',
    lastMessage: '已返回选课页面，正在重新验证任务状态'
  };
  pausedGrabTaskSnapshot = null;
  grabAuthResumeRound = Math.max(0, Number(savedSnapshot.round) || 0);
  grabEngine.restore(savedSnapshot);
}

function watchGrabAuthRecoveryPage(savedSnapshot) {
  cancelGrabAuthRecoveryWatch();
  if (typeof MutationObserver !== 'function') return;

  const taskId = activeGrabTaskId;
  const commandVersion = grabLifecycleCommandVersion;
  const deadline = Date.now() + GRAB_AUTH_LOGIN_TIMEOUT_MS;
  let observer = null;
  let timeoutId = null;
  let handling = false;
  let rerunPending = false;
  let cancelled = false;
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    if (timeoutId) clearTimeout(timeoutId);
    observer?.disconnect?.();
    if (grabAuthRecoveryWatchCancel === cancel) grabAuthRecoveryWatchCancel = null;
  };
  const check = async () => {
    if (cancelled) return;
    if (handling) {
      rerunPending = true;
      return;
    }
    if (activeGrabTaskId !== taskId || commandVersion !== grabLifecycleCommandVersion
      || !grabAuthRecovery?.pending) {
      cancel();
      return;
    }
    const pageStateReady = isGrabCoursePage()
      || (isGrabRoundSelectionPage() && grabAuthRecovery.stage !== 'SELECTING_ROUND')
      || (isGrabPreCoursePage() && grabAuthRecovery.stage !== 'ENTERING_COURSE');
    if (!pageStateReady && Date.now() >= deadline) {
      await requireManualGrabAuthRecovery(
        pausedGrabTaskSnapshot || savedSnapshot,
        '登录后未在限定时间内进入当前选课轮次，请手动点击轮次入口'
      );
      cancel();
      return;
    }
    if (!pageStateReady && isGrabLoginPage()) return;
    handling = true;
    try {
      await continueGrabAuthRecoveryFromPage(savedSnapshot, taskId, commandVersion);
    } finally {
      handling = false;
      if (!grabAuthRecovery?.pending || grabAuthRecovery.stage === 'MANUAL_REQUIRED') cancel();
      else if (rerunPending) {
        rerunPending = false;
        void check();
      }
    }
  };

  observer = new MutationObserver(() => { void check(); });
  observer.observe(document.documentElement || document, { childList: true, subtree: true, attributes: true });
  timeoutId = setTimeout(() => { void check(); }, Math.max(0, deadline - Date.now()));
  grabAuthRecoveryWatchCancel = cancel;
  void check();
}

async function enterGrabCourseFromPrePage(savedSnapshot) {
  if (grabAuthRecovery?.stage === 'ENTERING_COURSE') {
    await requireManualGrabAuthRecovery(savedSnapshot, '自动进入当前选课轮次后页面未跳转，请手动点击轮次入口');
    return;
  }

  const taskId = activeGrabTaskId;
  const commandVersion = grabLifecycleCommandVersion;
  const button = await waitForGrabPreCourseButton();
  if (activeGrabTaskId !== taskId || commandVersion !== grabLifecycleCommandVersion) return;
  if (!button) {
    await requireManualGrabAuthRecovery(savedSnapshot, '当前选课轮次入口尚不可用，请确认轮次后手动进入');
    return;
  }

  grabAuthRecovery.stage = 'ENTERING_COURSE';
  grabAuthRecovery.lastMessage = '已识别当前选课轮次，正在进入实际选课页面';
  pausedGrabTaskSnapshot = withGrabAuthRecovery(savedSnapshot);
  sendGrabRuntimeMessage({ action: 'grabStopped', state: pausedGrabTaskSnapshot });
  const response = await sendGrabTaskRuntime(pausedGrabTaskSnapshot);
  if (!response?.ok || activeGrabTaskId !== taskId || !grabAuthRecovery?.pending) return;

  const currentButton = currentGrabPreCourseButton();
  if (!currentButton || currentButton !== button) {
    await requireManualGrabAuthRecovery(savedSnapshot, '选课轮次入口在进入前发生变化，请确认后手动进入');
    return;
  }
  try {
    currentButton.click();
  } catch {
    await requireManualGrabAuthRecovery(savedSnapshot, '无法自动进入当前选课轮次，请手动点击轮次入口');
  }
}

const grabCourseProvider = globalThis.NjuGrabCourseProvider && grabModule && grabTaskModel
  ? globalThis.NjuGrabCourseProvider.createCourseProvider({
      document,
      taskModel: grabTaskModel,
      candidateStatus: grabModule.CANDIDATE_STATUS,
      getCurrentQueryScope: () => (typeof getCurrentPageQueryScope === 'function'
        ? getCurrentPageQueryScope()
        : currentCourseQueryScope(
            document.querySelector?.('.result-container[data-teachingclasstype], [data-teachingclasstype].result-container')
              || document.body
          )),
      scanDom: scanDomCandidates
    })
  : null;

const grabEngine = grabModule
  ? grabModule.createGrabEngine({
      setTimer: grabBackgroundTimer ? grabBackgroundTimer.setTimer : undefined,
      clearTimer: grabBackgroundTimer ? grabBackgroundTimer.clearTimer : undefined,
      adapter: {
        scan: grabCourseProvider?.scan || scanDomCandidates,
        attempt: async (candidate, context) => normalizeDomAttemptResultForScope(
          typeof getCurrentPageQueryScope === 'function'
            ? getCurrentPageQueryScope()
            : currentCourseQueryScope(document.body),
          await attemptDomCandidate(candidate, context)
        )
      },
      onState: handleGrabEngineState,
      onEvent: event => {
        if (!grabSoundEnabled || !grabAudioNotifier || !event) return;
        if (event.type === 'TARGET_SELECTED' || event.type === 'TASK_COMPLETED') {
          grabAudioNotifier.playSuccess();
        } else if (event.type === 'MANUAL_ATTENTION' || event.type === 'REMOTE_SLOT_FOUND') {
          grabAudioNotifier.playAttention();
        }
      },
      onLog: (entry, state) => sendGrabRuntimeMessage({
        action: 'grabLog',
        message: entry,
        state: exposeGrabState(state)
      }),
      onStopped: state => {
        if (state.phase === 'PAUSED_AUTH') {
          void beginGrabAuthRecovery(state);
          return;
        }
        grabAuthRecovery = null;
        pausedGrabTaskSnapshot = null;
        grabAuthResumeRound = 0;
        persistGrabTaskSnapshot(state, { immediate: true });
        sendGrabRuntimeMessage({ action: 'grabStopped', state });
      }
    })
  : null;

if (typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && latestGrabPageState?.running) {
      updateGrabPageCountdown(grabPageStatusPanel, latestGrabPageState);
    }
  });
}

if (!grabEngine) console.error('[AutoGrab] grab-engine.js 未加载，抢课模块不可用');

function getStateSnapshot() {
  const state = grabEngine?.getSnapshot() || unavailableGrabSnapshot('抢课引擎未加载');
  return exposeGrabState(state);
}

function startGrab(taskConfig, intervalMs) {
  if (!grabEngine) return getStateSnapshot();
  invalidateAutomaticCourseScopeNavigation();
  cancelGrabAuthRecoveryWatch();
  grabLifecycleCommandVersion += 1;
  grabAuthRecovery = null;
  pausedGrabTaskSnapshot = null;
  grabAuthResumeRound = 0;
  activeGrabTaskId = createGrabTaskId();
  activeGrabTaskRevision = 0;
  activeGrabTaskNeedsClaim = true;
  return grabEngine.start(taskConfig, intervalMs);
}

function stopGrab() {
  if (!grabEngine) return getStateSnapshot();
  invalidateAutomaticCourseScopeNavigation();
  cancelGrabAuthRecoveryWatch();
  grabLifecycleCommandVersion += 1;
  if (pausedGrabTaskSnapshot?.phase === 'PAUSED_AUTH' && grabAuthRecovery?.pending) {
    grabAuthRecovery = null;
    grabAuthResumeRound = 0;
    const stopped = {
      ...pausedGrabTaskSnapshot,
      running: false,
      phase: 'STOPPED',
      authRecovery: null,
      log: [...(pausedGrabTaskSnapshot.log || []), '⏹️ 登录恢复和课程监控已停止'].slice(-50)
    };
    pausedGrabTaskSnapshot = stopped;
    persistGrabTaskSnapshot(stopped, { immediate: true });
    return stopped;
  }
  const snapshot = grabEngine.stop('manual');
  persistGrabTaskSnapshot(snapshot, { immediate: true });
  return snapshot;
}

function runNowGrab() {
  if (!grabEngine?.runNow) {
    const result = { ok: false, code: 'UNAVAILABLE', message: '立即检查暂不可用' };
    showGrabPanelFeedback(result.message, 'warning');
    return result;
  }
  const result = grabEngine.runNow();
  renderGrabPageStatus(getStateSnapshot());
  return result;
}

function revokeGrabTaskLease(taskId) {
  if (!activeGrabTaskId || taskId !== activeGrabTaskId) return getStateSnapshot();
  invalidateAutomaticCourseScopeNavigation();
  grabLifecycleCommandVersion += 1;
  cancelGrabAuthRecoveryWatch();
  const snapshot = grabEngine?.stop('另一个选课标签页已接管') || getStateSnapshot();
  if (grabTaskPersistTimer) clearTimeout(grabTaskPersistTimer);
  grabTaskPersistTimer = null;
  pendingGrabTaskSnapshot = null;
  activeGrabTaskId = '';
  activeGrabTaskNeedsClaim = false;
  grabAuthRecovery = null;
  pausedGrabTaskSnapshot = null;
  grabAuthResumeRound = 0;
  return snapshot;
}

async function restoreGrabTaskFromSession() {
  if (!grabEngine) return;
  const commandVersion = grabLifecycleCommandVersion;
  try {
    const response = await chrome.runtime.sendMessage({ action: GRAB_TASK_RUNTIME_GET });
    const runtime = response?.ok ? response.runtime : null;
    const savedSnapshot = runtime?.snapshot;
    const savedRecovery = normalizeGrabAuthRecovery(savedSnapshot?.authRecovery);
    const recovering = savedSnapshot?.phase === 'PAUSED_AUTH' && savedRecovery?.pending;
    if ((!savedSnapshot?.running && !recovering)
      || commandVersion !== grabLifecycleCommandVersion
      || grabEngine.getSnapshot().running) return;

    grabLifecycleCommandVersion += 1;
    activeGrabTaskId = runtime.taskId;
    activeGrabTaskRevision = Math.max(0, Number(runtime.revision) || 0);
    activeGrabTaskNeedsClaim = false;
    if (savedSnapshot.running && (isGrabLoginPage() || isGrabRoundSelectionPage() || isGrabPreCoursePage())) {
      const preserveCurrentPage = isGrabRoundSelectionPage() || isGrabPreCoursePage();
      await beginGrabAuthRecovery({
        ...savedSnapshot,
        running: false,
        phase: 'PAUSED_AUTH'
      }, { preserveCurrentPage });
      if (grabAuthRecovery?.pending && grabAuthRecovery.stage === 'WAITING_LOGIN') {
        watchGrabAuthRecoveryPage(savedSnapshot);
      }
      return;
    }
    if (recovering) {
      grabAuthRecovery = savedRecovery;
      pausedGrabTaskSnapshot = withGrabAuthRecovery(savedSnapshot);
      sendGrabRuntimeMessage({ action: 'grabStopped', state: pausedGrabTaskSnapshot });
      if (isGrabRoundSelectionPage()) {
        watchGrabAuthRecoveryPage(savedSnapshot);
        return;
      }
      if (isGrabLoginPage()) {
        if (!['WAITING_LOGIN', 'MANUAL_REQUIRED'].includes(grabAuthRecovery.stage)) {
          grabAuthRecovery.stage = 'WAITING_LOGIN';
          grabAuthRecovery.lastMessage = '仍需完成选课登录，任务保持暂停';
          pausedGrabTaskSnapshot = withGrabAuthRecovery(savedSnapshot);
          await sendGrabTaskRuntime(pausedGrabTaskSnapshot);
        }
        if (grabAuthRecovery.stage === 'WAITING_LOGIN') {
          watchGrabAuthRecoveryPage(savedSnapshot);
        }
        return;
      }
      if (grabAuthRecovery.stage === 'MANUAL_REQUIRED' && !isGrabCoursePage()) return;
      if (isGrabPreCoursePage()) {
        if (grabAuthRecovery.stage === 'ENTERING_COURSE') {
          await enterGrabCourseFromPrePage(savedSnapshot);
        } else {
          watchGrabAuthRecoveryPage(savedSnapshot);
        }
        return;
      }
      if (!isGrabCoursePage()) {
        await routeGrabAuthRecoveryToPreCoursePage(savedSnapshot);
        return;
      }

      grabAuthRecovery = {
        ...savedRecovery,
        pending: false,
        stage: 'VERIFYING',
        lastMessage: '已返回选课页面，正在重新验证任务状态'
      };
      pausedGrabTaskSnapshot = null;
      grabAuthResumeRound = Math.max(0, Number(savedSnapshot.round) || 0);
      grabEngine.restore(savedSnapshot);
      return;
    }
    if (isGrabCoursePage()) {
      if (savedRecovery?.stage === 'VERIFYING') {
        grabAuthRecovery = savedRecovery;
        grabAuthResumeRound = Math.max(0, Number(savedSnapshot.round) || 0);
      }
      grabEngine.restore(savedSnapshot);
    }
  } catch {
    // Missing or unavailable session state leaves the page in the normal idle state.
  }
}

const grabTaskRestoreReady = restoreGrabTaskFromSession();
void initializeCourseTargetControls();


globalThis.NjuGrabRecoveryCoordinator = Object.freeze({
  getStateSnapshot,
  startGrab,
  stopGrab,
  runNowGrab,
  revokeGrabTaskLease,
  restoreGrabTaskFromSession,
  grabEngine,
  grabCourseProvider,
  grabTaskRestoreReady
});
