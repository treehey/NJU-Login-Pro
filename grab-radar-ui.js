// grab-radar-ui.js - 选课页面课程雷达悬浮窗（Shadow DOM 强隔离）、轻量倒计时更新与行内“加入监控”按钮。

const GRAB_TASK_CONFIG_KEY = grabTaskModel.STORAGE_KEY;
const GRAB_PAGE_ENHANCEMENTS_ENABLED_KEY = 'nju_grab_page_enhancements_enabled';
const GRAB_SOUND_ENABLED_KEY = 'nju_grab_sound_enabled';
const GRAB_UI_THEME_KEY = 'nju_ui_theme';
const grabBackgroundTimer = globalThis.NjuGrabTimer?.createBackgroundSafeTimer?.() || null;
const grabAudioNotifier = globalThis.NjuGrabTimer?.createAudioNotifier?.() || null;
let grabSoundEnabled = true;
let grabUiTheme = 'system';
let lastSyncedBadgeKey = '';
const GRAB_TARGET_BUTTON_CLASS = 'nju-grab-add-target';
const GRAB_PAGE_STATUS_CLASS = 'nju-grab-status-panel';
const GRAB_PANEL_WIDTH_KEY = 'njuGrabPanelWidth';
const GRAB_PANEL_MINI_TUTORIAL_KEY = 'njuGrabPanelMiniTutorialSeen';
const GRAB_PANEL_HEIGHT_KEY = 'njuGrabPanelHeight';
const GRAB_PANEL_HIDE_SELECTED_KEY = 'njuGrabPanelHideSelected';
const PUBLIC_FAVORITE_TIP_SEEN_KEY = 'nju_grab_public_favorite_tip_seen';
const GRAB_INTERVAL_PRESETS = Object.freeze([1000, 2000, 3000, 5000, 10000, 30000]);
let configuredGrabTargetIds = new Set();
let configuredGrabTargets = [];
let configuredGrabGroups = [];
let configuredGrabInterval = 5000;
let grabTargetDecorateTimer = null;
let grabTargetObserver = null;
let grabPageStatusPanel = null;
let grabRadarShadowHost = null;
let grabRadarMountRoot = null;
let grabPageStatusTimer = null;
let grabPanelFeedbackTimer = null;
let grabPageStatusExpanded = false;
let grabPageStatusAutoExpandedRunId = 0;
let latestGrabPageState = null;
let grabPageStatusErrorReported = false;
let pendingGrabRemoval = null;
let grabPanelDismissHandlers = null;
let openGrabTargetMenu = null;
let openGrabTargetMenuTrigger = null;
let grabMoreMenu = null;
let grabMoreButton = null;
let grabPageEnhancementsEnabled = true;
let grabPanelHideSelected = false;
let grabPanelTranslateX = 0;
let grabPanelTranslateY = 0;
let automaticCourseScopeNavigationTimer = null;
let automaticCourseScopeNavigationInFlight = false;
let automaticCourseScopeNavigationInFlightToken = null;
let automaticCourseScopeNavigationGeneration = 0;
const automaticCourseScopeLastAttempt = new Map();
const automaticCourseScopeLastAttemptRunId = new Map();

function invalidateAutomaticCourseScopeNavigation() {
  automaticCourseScopeNavigationGeneration += 1;
  if (automaticCourseScopeNavigationTimer !== null) {
    clearTimeout(automaticCourseScopeNavigationTimer.timeoutId ?? automaticCourseScopeNavigationTimer);
    automaticCourseScopeNavigationTimer = null;
  }
  automaticCourseScopeNavigationInFlight = false;
  automaticCourseScopeNavigationInFlightToken = null;
}

function automaticCourseScopeNavigationToken() {
  return {
    generation: automaticCourseScopeNavigationGeneration,
    runId: Math.max(0, Number(latestGrabPageState?.runId) || 0)
  };
}

function isAutomaticCourseScopeNavigationActive(token) {
  if (!token || token.generation !== automaticCourseScopeNavigationGeneration) return false;
  if (!latestGrabPageState?.running) return false;
  const currentRunId = Math.max(0, Number(latestGrabPageState.runId) || 0);
  return currentRunId === token.runId;
}

function missingCourseScopesForState(source) {
  const missingScopes = new Set();
  if (!source?.running) return missingScopes;
  const runtimeTargets = Array.isArray(source.configuredTargets) && source.configuredTargets.length > 0
    ? source.configuredTargets
    : configuredGrabTargets;
  for (const target of runtimeTargets) {
    const state = source.targetStates?.[target.targetId];
    if (!state) continue;
    // 优先消费结构化 deferredReason 与 requiredScope，兼容旧版仅带中文文案的快照。
    const scopeDeferred = state.deferredReason === 'SCOPE_TEMPLATE_MISSING'
      || state.deferredReason === 'SCOPE_MISMATCH'
      || String(state.lastMessage || '').includes('课程分类');
    if (scopeDeferred) {
      const scope = state.requiredScope || target.queryScope || target.teachingClassType;
      if (scope) missingScopes.add(scope);
    }
  }
  return missingScopes;
}

function readGrabPanelPreference(key) {
  try {
    return globalThis.localStorage?.getItem(key) || null;
  } catch {
    return null;
  }
}

function writeGrabPanelPreference(key, value) {
  try {
    globalThis.localStorage?.setItem(key, String(value));
  } catch {}
}

function removeGrabPanelPreference(key) {
  try {
    globalThis.localStorage?.removeItem(key);
  } catch {}
}

function clampGrabPanelToBounds(panel = grabPageStatusPanel) {
  if (!panel || !panel.isConnected) return;
  const viewportHeight = Number(globalThis.innerHeight) || 800;
  const viewportWidth = Number(globalThis.innerWidth) || 1200;

  const maxSafeHeight = Math.max(120, viewportHeight - 36);
  const heightProp = typeof panel.style?.getPropertyValue === 'function'
    ? panel.style.getPropertyValue('--nju-panel-height')
    : (panel.style ? panel.style['--nju-panel-height'] : null);
  if (heightProp && typeof heightProp === 'string' && heightProp.endsWith('px')) {
    const parsedH = parseFloat(heightProp);
    if (!Number.isNaN(parsedH) && parsedH > maxSafeHeight) {
      if (typeof panel.style?.setProperty === 'function') {
        panel.style.setProperty('--nju-panel-height', `${maxSafeHeight}px`);
      } else if (panel.style) {
        panel.style['--nju-panel-height'] = `${maxSafeHeight}px`;
      }
      writeGrabPanelPreference(GRAB_PANEL_HEIGHT_KEY, maxSafeHeight);
    }
  }

  if (typeof panel.getBoundingClientRect !== 'function') return;
  // 单次读取布局几何并以纯数学计算投影后偏移，消除连续三次强制同步回流与旧坐标误算。
  const rect = panel.getBoundingClientRect();
  if (!rect || typeof rect.top !== 'number') return;
  let deltaY = 0;
  let deltaX = 0;

  if (rect.top < 12) {
    deltaY = Math.ceil(12 - rect.top);
  }
  const projectedTop = rect.top + deltaY;
  const projectedBottom = typeof rect.bottom === 'number' ? rect.bottom + deltaY : null;
  if (projectedBottom !== null && projectedBottom > viewportHeight - 12 && projectedTop > 12) {
    const maxShiftUp = projectedTop - 12;
    const shiftUp = Math.min(projectedBottom - (viewportHeight - 12), maxShiftUp);
    if (shiftUp > 0) deltaY -= Math.ceil(shiftUp);
  }

  if (typeof rect.left === 'number') {
    if (rect.left < 12) {
      deltaX = Math.ceil(12 - rect.left);
    } else if (typeof rect.right === 'number' && rect.right > viewportWidth - 12) {
      deltaX = -Math.ceil(rect.right - (viewportWidth - 12));
    }
  }

  if ((deltaX !== 0 || deltaY !== 0) && panel.style) {
    grabPanelTranslateX += deltaX;
    grabPanelTranslateY += deltaY;
    panel.style.transform = (grabPanelTranslateX === 0 && grabPanelTranslateY === 0)
      ? ''
      : `translate3d(${grabPanelTranslateX}px, ${grabPanelTranslateY}px, 0)`;
  }
}

function isGrabSelectedTarget(target, state) {
  return state?.targetStates?.[target?.targetId]?.phase === 'SELECTED';
}

function isGrabPanelEditableStopped(state) {
  return !state?.running && state?.phase !== 'PAUSED_AUTH' && !state?.authRecovery?.pending;
}

function isGrabAuthRecoveryActive(state) {
  return state?.phase === 'PAUSED_AUTH' || Boolean(state?.authRecovery?.pending);
}

function grabTargetIdSetMatches(left, right) {
  const leftIds = new Set((Array.isArray(left) ? left : []).map(target => String(target?.targetId || '')).filter(Boolean));
  const rightIds = new Set((Array.isArray(right) ? right : []).map(target => String(target?.targetId || '')).filter(Boolean));
  return leftIds.size === rightIds.size && [...leftIds].every(targetId => rightIds.has(targetId));
}

function readGrabPanelBooleanPreference(key) {
  return readGrabPanelPreference(key) === 'true';
}

function showGrabPanelFeedback(message, tone = 'info', durationMs = 3500) {
  const panel = grabPageStatusPanel;
  const node = panel?.querySelector?.('[data-nju-grab-panel-feedback]');
  if (!node) return;
  if (message && !grabPageStatusExpanded) setGrabPageStatusExpanded(true);
  node.textContent = String(message || '');
  node.dataset.tone = tone;
  node.hidden = !message;
  if (grabPanelFeedbackTimer) clearTimeout(grabPanelFeedbackTimer);
  grabPanelFeedbackTimer = setTimeout(() => {
    if (node) node.hidden = true;
    grabPanelFeedbackTimer = null;
  }, Math.max(1000, Number(durationMs) || 3500));
}

function buildGrabDiagnosticSummary(state) {
  const source = state && typeof state === 'object' ? state : {};
  const scan = source.lastScan && typeof source.lastScan === 'object' ? source.lastScan : {};
  const targetStates = source.targetStates && typeof source.targetStates === 'object'
    ? Object.values(source.targetStates) : [];
  const counts = {
    configured: Math.max(0, Number(source.initialTargetCount) || Number(source.configuredTargets?.length) || 0),
    remaining: Math.max(0, Number(source.remainingTargets?.length) || 0),
    selected: targetStates.filter(item => item?.phase === 'SELECTED').length,
    retrying: Math.max(0, Number(source.retryingTargetCount) || 0)
  };
  return [
    `phase=${String(source.phase || 'STOPPED')}`,
    `running=${Boolean(source.running)}`,
    `round=${Math.max(0, Number(source.round) || 0)}`,
    `counts=${counts.configured}/${counts.remaining}/${counts.selected}/${counts.retrying}`,
    `scanMode=${String(scan.mode || 'NONE')}`,
    `outcome=${String(scan.outcome || source.lastTransientOutcome || 'NONE')}`,
    `timing=${Math.max(0, Number(source.lastRoundDurationMs) || Number(scan.durationMs) || 0)}ms`
  ].join('\n');
}

function copyGrabDiagnosticSummary() {
  const summary = buildGrabDiagnosticSummary(latestGrabPageState || getStateSnapshot?.() || {});
  try {
    const result = globalThis.navigator?.clipboard?.writeText?.(summary);
    if (result?.then) {
      return result.then(() => {
        showGrabPanelFeedback('已复制脱敏诊断摘要', 'success');
        return { ok: true, summary };
      }).catch(() => {
        showGrabPanelFeedback('复制失败，请检查浏览器剪贴板权限', 'danger');
        return { ok: false, code: 'CLIPBOARD_FAILED', message: '复制失败，请检查浏览器剪贴板权限' };
      });
    }
  } catch {}
  showGrabPanelFeedback('复制失败，请检查浏览器剪贴板权限', 'danger');
  return Promise.resolve({ ok: false, code: 'CLIPBOARD_FAILED', message: '复制失败，请检查浏览器剪贴板权限' });
}

async function persistGrabInterval(intervalMs) {
  const interval = GRAB_INTERVAL_PRESETS.includes(Number(intervalMs)) ? Number(intervalMs) : 5000;
  if (!chrome.storage?.local) return interval;
  if (globalThis.NjuGrabConfigStore?.mutateViaRuntime) {
    const result = await globalThis.NjuGrabConfigStore.mutateViaRuntime({ op: 'setInterval', intervalMs: interval });
    if (result?.ok) {
      configuredGrabInterval = result.config?.intervalMs || interval;
      return configuredGrabInterval;
    }
  }
  const stored = await chrome.storage.local.get([GRAB_TASK_CONFIG_KEY, 'nju_grab_courses', 'nju_grab_interval']);
  const current = grabTaskModel.normalizeTaskConfig(stored[GRAB_TASK_CONFIG_KEY], {
    legacyCourseText: stored.nju_grab_courses,
    intervalMs: stored.nju_grab_interval
  });
  await chrome.storage.local.set({
    [GRAB_TASK_CONFIG_KEY]: { ...current, intervalMs: interval, updatedAt: Date.now() },
    nju_grab_interval: interval
  });
  configuredGrabInterval = interval;
  return interval;
}

function formatGrabInterval(intervalMs) {
  const interval = Math.max(100, Number(intervalMs) || 5000);
  return `${Number((interval / 1000).toFixed(3))} 秒`;
}

function grabPageScanLabel(scan) {
  if (!scan || typeof scan !== 'object') return '查询通道待命';
  const compared = Math.max(0, Number(scan.shadowComparison?.comparisonCount) || 0);
  const mismatched = Math.max(0, Number(scan.shadowComparison?.mismatchedComparisonCount) || 0);
  const comparison = compared > 0
    ? ` · 核对 ${compared}${mismatched > 0 ? `/差异 ${mismatched}` : '/一致'}`
    : '';
  if (scan.mode === 'NETWORK') {
    const deferred = Math.max(0, Number(scan.deferredTargetCount) || 0);
    const publicDeferred = Math.min(deferred, Math.max(0, Number(scan.publicDeferredTargetCount) || 0));
    const scoped = Math.max(0, Number(scan.scopeDeferredTargetCount) || 0);
    const waits = [
      deferred - publicDeferred > 0 ? `${deferred - publicDeferred} 个下轮分批` : '',
      publicDeferred > 0 ? `${publicDeferred} 个公共课限速轮转` : '',
      scoped > 0 ? `${scoped} 个等待分类` : ''
    ].filter(Boolean).join(' · ');
    return waits ? `接口查询 · ${waits}${comparison}` : `接口查询${comparison}`;
  }
  if (scan.mode === 'NETWORK_WITH_DOM') {
    const materialized = Math.max(0, Number(scan.materializedQueryCount) || 0);
    const publicDeferred = Math.max(0, Number(scan.publicDeferredTargetCount) || 0);
    const publicWait = publicDeferred > 0 ? ` · ${publicDeferred} 个公共课限速轮转` : '';
    return materialized > 0
      ? `接口命中 · 当前页确认${publicWait}${comparison}`
      : `接口查询 · 当前页校验${publicWait}${comparison}`;
  }
  if (scan.mode === 'DOM_FALLBACK') return 'DOM 兼容扫描';
  if (scan.mode === 'ERROR') return '查询暂时异常';
  return '查询通道待命';
}

function grabPageTargetPresentation(state, running, timing = {}) {
  if (!state || typeof state !== 'object') {
    return { label: '待启动', detail: '', tone: 'idle' };
  }
  const detail = String(state.lastMessage || '').trim();
  const currentTime = Number(timing.currentTime) || Date.now();
  const nextRunAt = Math.max(0, Number(timing.nextRunAt) || 0);
  const secondsHint = timestamp => timestamp > currentTime
    ? `${Math.max(1, Math.ceil((timestamp - currentTime) / 1000))}s 后`
    : '';
  const nextCheck = secondsHint(nextRunAt);
  if (state.phase === 'SELECTED') return { label: '已选', detail: detail || '已二次确认选课结果', tone: 'success' };
  if (state.phase === 'READY') return { label: '发现余量', detail: detail || '等待进入提交', tone: 'active' };
  if (state.phase === 'SUBMITTING') return { label: '提交中', detail: detail || '正在等待服务端结果', tone: 'active' };
  if (state.phase === 'VERIFYING') return { label: '验证中', detail: detail || '正在二次确认选课结果', tone: 'active' };
  if (state.phase === 'RETRY') {
    const retryHint = secondsHint(Math.max(0, Number(state.retryAt) || 0));
    return {
      label: '等待重试',
      detail: retryHint ? `${retryHint}自动重试` : detail || '临时错误退避中',
      tone: 'warning'
    };
  }
  if (state.phase === 'SKIPPED') return { label: '同组完成', detail: detail || '课程组已满足要求', tone: 'muted' };
  if (state.phase === 'BLOCKED') return { label: '需处理', detail: detail || '存在不可恢复限制', tone: 'danger' };
  if (!running) return { label: '待启动', detail: '', tone: 'idle' };
  if (detail.includes('课程分类发现余量')) return { label: '切页提交', detail, tone: 'warning' };
  if (detail.includes('其他课程分类')) return { label: '跨页待查', detail, tone: 'muted' };
  if (detail.includes('课程分类')) return { label: '等待分类', detail, tone: 'muted' };
  if (state.lastOutcome === 'FULL') {
    return {
      label: '已满监控',
      detail: nextCheck ? `当前无余量，${nextCheck}再次检查` : detail || '当前无余量，继续监控',
      tone: 'warning'
    };
  }
  if (state.lastOutcome === 'NOT_FOUND') {
    return {
      label: '暂未找到',
      detail: nextCheck ? `${nextCheck}再次查找` : detail || '等待下一轮查询',
      tone: 'muted'
    };
  }
  if (detail.includes('分批查询')) return { label: '分批待查', detail, tone: 'muted' };
  return {
    label: '监控中',
    detail: nextCheck ? `${nextCheck}检查` : detail || '等待下一轮查询',
    tone: 'active'
  };
}

function grabPageSummaryPresentation(state, currentTime = Date.now()) {
  const source = state && typeof state === 'object' ? state : {};
  const runtimeTargets = Array.isArray(source.configuredTargets) ? source.configuredTargets : [];
  const isTerminalSnapshot = ['COMPLETED', 'FAILED'].includes(source.phase);
  const useRuntimeConfig = Boolean(source.running) || isGrabAuthRecoveryActive(source)
    || (isTerminalSnapshot && runtimeTargets.length > 0
      && grabTargetIdSetMatches(runtimeTargets, configuredGrabTargets));
  const configuredCount = useRuntimeConfig
    && runtimeTargets.length > 0 ? runtimeTargets.length : configuredGrabTargets.length;
  const configuredGroupCount = useRuntimeConfig
    ? Math.max(0, Number(source.totalGroups) || configuredCount)
    : Math.max(0, configuredGrabGroups.length || configuredCount);
  const round = Math.max(0, Number(source.round) || 0);
  const globalRetryAt = Math.max(0, Number(source.globalRetryAt) || 0);
  const nextRetryAt = Math.max(0, Number(source.nextRetryAt) || 0);
  const retryingTargetCount = Math.max(0, Number(source.retryingTargetCount) || 0);
  const nextRunAt = Math.max(0, Number(source.nextRunAt) || 0);
  const secondsUntil = timestamp => Math.max(1, Math.ceil((timestamp - currentTime) / 1000));

  const authView = grabAuthPresentation.present(source, { groupCount: configuredGroupCount });
  if (authView) {
    return {
      title: authView.title,
      subtitle: authView.subtitle,
      tone: authView.tone
    };
  }
  if (source.phase === 'PAUSED_STRUCTURE') {
    return {
      title: '页面结构异常，监控已暂停',
      subtitle: '请刷新页面或更新扩展后重试',
      tone: 'danger'
    };
  }
  if (source.running) {
    if (globalRetryAt > currentTime) {
      return {
        title: `暂时退避 · ${secondsUntil(globalRetryAt)}s`,
        subtitle: `${grabPageScanLabel(source.lastScan)} · 不会重复提交`,
        tone: 'warning'
      };
    }
    if (source.inFlight) {
      return {
        title: '正在检查课程',
        subtitle: `第 ${round} 轮 · ${grabPageScanLabel(source.lastScan)}`,
        tone: 'active'
      };
    }
    if (nextRetryAt > currentTime && retryingTargetCount > 0) {
      return {
        title: '课程监控运行中 · 部分退避',
        subtitle: `${retryingTargetCount} 个目标等待重试，其余目标继续检查`,
        tone: 'warning'
      };
    }

    const activeStates = Object.values(source.targetStates || {}).filter(s => s.phase !== 'SKIPPED' && s.phase !== 'SELECTED');
    const isAllOutOfScope = activeStates.length > 0 && activeStates.every(s => String(s.lastMessage || '').includes('课程分类'));
    if (isAllOutOfScope) {
      return {
        title: '等待跳转到课程分类',
        subtitle: '请点击下方带下划线的状态，或手动切换选课页签',
        tone: 'warning'
      };
    }
    return {
      title: '课程监控运行中',
      subtitle: nextRunAt > currentTime
        ? `第 ${round} 轮 · ${secondsUntil(nextRunAt)}s 后检查`
        : `第 ${round} 轮 · 准备下一次检查`,
      tone: 'active'
    };
  }
  if (source.phase === 'COMPLETED' && useRuntimeConfig) {
    return { title: '课程组已完成', subtitle: '选课结果已经二次确认', tone: 'success' };
  }
  if (source.phase === 'FAILED' && useRuntimeConfig) {
    return { title: '任务需要处理', subtitle: '请查看目标状态并调整配置', tone: 'danger' };
  }
  return {
    title: configuredCount > 0 ? `已配置 ${configuredCount} 门课程` : '课程监控待启动',
    subtitle: configuredCount > 0 ? '尚未监控 · 准备就绪' : '先在课程旁加入目标',
    tone: 'idle'
  };
}

function setGrabPageStatusExpanded(expanded) {
  grabPageStatusExpanded = Boolean(expanded);
  if (!grabPageStatusPanel) return;
  const mini = grabPageStatusPanel.classList.contains('is-mini');
  grabPageStatusPanel.classList.toggle('is-expanded', grabPageStatusExpanded);
  const toggle = grabPageStatusPanel.querySelector('[data-nju-grab-status-toggle]');
  const body = grabPageStatusPanel.querySelector('[data-nju-grab-status-body]');
  toggle?.setAttribute('aria-expanded', String(!mini && grabPageStatusExpanded));
  if (body) body.hidden = mini || !grabPageStatusExpanded;
}

function dismissGrabPanelMiniTutorial(panel) {
  const tooltip = panel?.querySelector?.('.nju-grab-tutorial-tooltip');
  tooltip?.remove?.();
  panel?.classList?.remove('has-mini-tutorial');
  panel?.querySelector?.('.nju-grab-resize-handle-l')?.classList.remove('is-tutoring');
  writeGrabPanelPreference(GRAB_PANEL_MINI_TUTORIAL_KEY, '1');
}

function setGrabPanelMiniMode(panel, mini, { dismissTutorial = false } = {}) {
  if (!panel) return;
  const enabled = Boolean(mini);
  panel.classList.toggle('is-mini', enabled);
  const toggle = panel.querySelector('[data-nju-grab-status-toggle]');
  const body = panel.querySelector('[data-nju-grab-status-body]');
  toggle?.setAttribute('aria-expanded', String(!enabled && grabPageStatusExpanded));
  toggle?.setAttribute('aria-label', enabled ? '展开课程监控面板' : '折叠或展开课程监控状态');
  if (body) body.hidden = enabled || !grabPageStatusExpanded;
  if (dismissTutorial) dismissGrabPanelMiniTutorial(panel);
  if (!enabled) clampGrabPanelToBounds(panel);
}

function revealGrabPageStatusPanel() {
  const panel = grabPageStatusPanel;
  if (!panel) return null;
  panel.style.display = '';
  const restore = document.getElementById?.('nju-grab-restore-btn');
  restore?.remove?.();
  setGrabPageStatusExpanded(true);
  clampGrabPanelToBounds(panel);
  return panel;
}

const GRAB_RADAR_HOST_ID = 'nju-grab-radar-host';

function ensureGrabRadarMountRoot() {
  if (grabRadarMountRoot && (!grabRadarShadowHost || grabRadarShadowHost.isConnected !== false)) {
    return grabRadarMountRoot;
  }
  if (!document.body || typeof document.createElement !== 'function') return null;
  // 真实浏览器下通过 open Shadow DOM + 独立样式表强隔离学校页面 CSS；
  // 离线单元测试夹具无 attachShadow / runtime.getURL 时平滑回退到 document.body。
  const canUseShadow = typeof document.body.attachShadow === 'function'
    && typeof chrome?.runtime?.getURL === 'function';
  if (!canUseShadow) {
    grabRadarShadowHost = null;
    grabRadarMountRoot = document.body;
    return grabRadarMountRoot;
  }
  let host = document.getElementById?.(GRAB_RADAR_HOST_ID) || null;
  if (!host) {
    host = document.createElement('div');
    host.id = GRAB_RADAR_HOST_ID;
    host.style.cssText = 'position:fixed;inset:0;width:0;height:0;overflow:visible;z-index:2147483000;pointer-events:none;';
    document.body.appendChild(host);
  }
  const shadow = host.shadowRoot || host.attachShadow({ mode: 'open' });
  if (!shadow.querySelector?.('link[data-nju-grab-radar-style]')) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = chrome.runtime.getURL('grab-radar-ui.css');
    link.setAttribute('data-nju-grab-radar-style', 'true');
    shadow.appendChild(link);
  }
  grabRadarShadowHost = host;
  grabRadarMountRoot = shadow;
  applyGrabRadarTheme(grabUiTheme);
  return shadow;
}

function applyGrabRadarTheme(theme = grabUiTheme) {
  grabUiTheme = theme === 'dark' || theme === 'light' ? theme : 'system';
  if (!grabRadarShadowHost) return;
  if (grabUiTheme === 'system') {
    grabRadarShadowHost.removeAttribute?.('data-theme');
  } else {
    grabRadarShadowHost.setAttribute?.('data-theme', grabUiTheme);
  }
}

function eventTargetsSelector(event, selector) {
  if (typeof event?.composedPath === 'function') {
    for (const node of event.composedPath()) {
      if (node?.matches?.(selector) || node?.closest?.(selector)) return true;
    }
    return false;
  }
  return Boolean(event?.target?.closest?.(selector));
}

function hideGrabPageStatusPanel() {
  const panel = grabPageStatusPanel;
  if (!panel) return false;
  closeGrabMoreMenuPortal();
  closeGrabTargetMenuPortal();
  panel.style.display = 'none';
  const mountRoot = ensureGrabRadarMountRoot() || document.body;
  let restoreBtn = mountRoot?.querySelector?.('#nju-grab-restore-btn')
    || document.getElementById?.('nju-grab-restore-btn');
  if (!restoreBtn && document.createElement) {
    restoreBtn = document.createElement('button');
    restoreBtn.id = 'nju-grab-restore-btn';
    restoreBtn.type = 'button';
    restoreBtn.title = '恢复课程监控面板';
    restoreBtn.setAttribute('aria-label', '恢复课程监控面板');
    restoreBtn.textContent = '◉';
    Object.assign(restoreBtn.style, {
      position: 'fixed', bottom: '24px', right: '24px', width: '44px', height: '44px',
      borderRadius: '50%', background: '#ffffff', border: '1px solid rgba(0,0,0,0.08)',
      boxShadow: '0 4px 16px rgba(0,0,0,0.12)', display: 'flex', alignItems: 'center',
      justifyContent: 'center', cursor: 'pointer', color: '#007aff', zIndex: '2147483647'
    });
    restoreBtn.addEventListener('click', () => {
      restoreBtn.remove();
      panel.style.display = '';
      setGrabPageStatusExpanded(true);
      clampGrabPanelToBounds(panel);
    });
    mountRoot?.appendChild(restoreBtn);
  }
  return true;
}

function resetGrabPanelPositionAndSize(panel) {
  removeGrabPanelPreference(GRAB_PANEL_WIDTH_KEY);
  removeGrabPanelPreference(GRAB_PANEL_HEIGHT_KEY);
  grabPanelTranslateX = 0;
  grabPanelTranslateY = 0;
  panel?.style?.removeProperty?.('--nju-panel-width');
  panel?.style?.removeProperty?.('--nju-panel-height');
  panel?.style?.removeProperty?.('transform');
  if (panel) panel.dataset.lastTopClick = '0';
  showGrabPanelFeedback('面板位置和尺寸已重置', 'success');
}

function closeGrabTargetMenuPortal({ restoreFocus = false } = {}) {
  const trigger = openGrabTargetMenuTrigger;
  openGrabTargetMenu?.remove?.();
  openGrabTargetMenu = null;
  openGrabTargetMenuTrigger = null;
  trigger?.setAttribute?.('aria-expanded', 'false');
  if (restoreFocus) trigger?.focus?.();
}

function closeGrabMoreMenuPortal() {
  if (grabMoreMenu) grabMoreMenu.hidden = true;
  grabMoreButton?.setAttribute?.('aria-expanded', 'false');
}

function openGrabTargetMenuPortal(target, trigger) {
  closeGrabMoreMenuPortal();
  closeGrabTargetMenuPortal();
  const menu = document.createElement('div');
  menu.className = 'nju-grab-target-menu';
  menu.setAttribute('role', 'menu');
  const scope = target?.queryScope || target?.teachingClassType;
  if (scope) {
    const jump = document.createElement('button');
    jump.type = 'button';
    jump.setAttribute('role', 'menuitem');
    jump.textContent = `前往${courseScopeLabel(scope)}分类`;
    jump.addEventListener('click', event => {
      event.preventDefault();
      closeGrabTargetMenuPortal();
      jumpToCourseTab(scope, true);
    });
    menu.appendChild(jump);
  }
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'nju-grab-target-remove';
  remove.setAttribute('role', 'menuitem');
  remove.textContent = '移除监控';
  remove.setAttribute('aria-label', `移除监控目标：${grabTaskModel.targetLabel(target)}`);
  remove.addEventListener('click', event => {
    event.preventDefault();
    closeGrabTargetMenuPortal();
    requestGrabTargetRemoval(target, trigger);
  });
  menu.appendChild(remove);
  const mountRoot = ensureGrabRadarMountRoot() || document.body;
  mountRoot?.appendChild(menu);
  openGrabTargetMenu = menu;
  openGrabTargetMenuTrigger = trigger;
  trigger?.setAttribute?.('aria-expanded', 'true');
  const rect = trigger?.getBoundingClientRect?.();
  if (rect) {
    const viewportHeight = Number(globalThis.innerHeight) || 800;
    const viewportWidth = Number(globalThis.innerWidth) || 1200;
    const menuHeight = 90;
    const menuWidth = 150;
    menu.style.top = `${Math.max(8, rect.bottom + menuHeight > viewportHeight ? rect.top - menuHeight - 4 : rect.bottom + 4)}px`;
    menu.style.left = `${Math.max(8, Math.min(viewportWidth - menuWidth - 8, rect.right - menuWidth))}px`;
  }
  menu.querySelector('button')?.focus?.();
}

function removeGrabPageStatusPanel() {
  if (grabPageStatusTimer) clearTimeout(grabPageStatusTimer);
  grabPageStatusTimer = null;
  if (grabPanelFeedbackTimer) clearTimeout(grabPanelFeedbackTimer);
  grabPanelFeedbackTimer = null;
  grabPageStatusPanel?.remove();
  grabMoreMenu?.remove?.();
  grabMoreMenu = null;
  grabMoreButton = null;
  grabPanelTranslateX = 0;
  grabPanelTranslateY = 0;
  grabRadarMountRoot?.querySelector?.('#nju-grab-restore-btn')?.remove?.();
  document.getElementById?.('nju-grab-restore-btn')?.remove?.();
  if (grabRadarShadowHost) {
    grabRadarShadowHost.remove?.();
    grabRadarShadowHost = null;
  }
  grabRadarMountRoot = null;
  if (grabPanelDismissHandlers) {
    document.removeEventListener('pointerdown', grabPanelDismissHandlers.pointerdown);
    document.removeEventListener('keydown', grabPanelDismissHandlers.keydown);
    if (typeof globalThis.window?.removeEventListener === 'function') {
      globalThis.window.removeEventListener('scroll', grabPanelDismissHandlers.dismissFloatingMenus, true);
      globalThis.window.removeEventListener('resize', grabPanelDismissHandlers.onWindowResize || grabPanelDismissHandlers.dismissFloatingMenus);
    }
    grabPanelDismissHandlers = null;
  }
  closeGrabTargetMenuPortal();
  grabPageStatusPanel = null;
}

function removeGrabPageTargetControls() {
  if (grabTargetDecorateTimer) clearTimeout(grabTargetDecorateTimer);
  grabTargetDecorateTimer = null;
  document.querySelectorAll(`.${GRAB_TARGET_BUTTON_CLASS}`).forEach(button => button.remove());
  document.querySelectorAll('.nju-grab-enhanced').forEach(row => row.classList.remove('nju-grab-enhanced'));
  document.querySelectorAll('.nju-grab-enhanced-row').forEach(row => row.classList.remove('nju-grab-enhanced-row'));
  document.querySelectorAll('.nju-grab-card-actions').forEach(actions => actions.classList.remove('nju-grab-card-actions'));
}

function removeGrabPageEnhancements() {
  removeGrabPageStatusPanel();
  removeGrabPageTargetControls();
}

async function setGrabPageEnhancementsEnabled(enabled, options = {}) {
  grabPageEnhancementsEnabled = Boolean(enabled);
  if (!grabPageEnhancementsEnabled) removeGrabPageEnhancements();
  if (options.persist !== false && chrome.storage?.local) {
    await chrome.storage.local.set({ [GRAB_PAGE_ENHANCEMENTS_ENABLED_KEY]: grabPageEnhancementsEnabled });
  }
  if (grabPageEnhancementsEnabled) {
    updateGrabPageStatus(latestGrabPageState || {});
    decorateCourseTargets();
  }
}

function ensureGrabPageStatusPanel() {
  if (grabPageStatusPanel?.isConnected) return grabPageStatusPanel;
  if (!grabPageEnhancementsEnabled || !isGrabCoursePage()
    || !document.body || typeof document.createElement !== 'function') return null;
  const panel = document.createElement('aside');
  panel.className = GRAB_PAGE_STATUS_CLASS;
  panel.setAttribute('aria-label', '课程监控状态');
  panel.innerHTML = `
    <div class="nju-grab-pill-grabber" data-resize="top"></div>
    <div class="nju-grab-resize-handle-l" data-resize="left" role="button" tabindex="0" aria-label="连续点按两次收成胶囊，按回车键也可收起" title="连续点按两次收成胶囊"></div>
    <div class="nju-grab-status-head">
      <button class="nju-grab-status-toggle" type="button" data-nju-grab-status-toggle aria-expanded="false">
        <svg class="nju-grab-drag-handle" aria-hidden="true" viewBox="0 0 24 24" width="14" height="14" fill="currentColor" style="opacity: 0.3; cursor: grab;"><path d="M8 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM8 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM8 18a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM20 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM20 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM20 18a2 2 0 1 1-4 0 2 2 0 0 1 4 0z"/></svg>
        <span class="nju-grab-radar-dot" aria-hidden="true"></span>
        <span class="nju-grab-status-copy" aria-live="polite">
          <strong data-nju-grab-status-title>课程监控待启动</strong>
          <span data-nju-grab-status-subtitle>先在课程旁加入目标</span>
        </span>
        <span class="nju-grab-status-chevron" aria-hidden="true"></span>
      </button>
      <div class="nju-grab-status-actions">
         <button class="nju-grab-control-btn" type="button" data-nju-grab-control aria-label="开始监控"></button>
         <button class="nju-grab-more-btn" type="button" data-nju-grab-more aria-expanded="false" aria-haspopup="menu" aria-label="更多课程监控操作" title="更多">•••</button>
         <button class="nju-grab-status-close" type="button" data-nju-grab-status-close aria-label="隐藏面板" title="隐藏课程监控面板">×</button>
         <div class="nju-grab-more-menu" data-nju-grab-more-menu role="menu" hidden>
           <button type="button" role="menuitem" data-nju-grab-import-favorites>导入当前收藏页课程</button>
           <button type="button" role="menuitem" data-nju-grab-toggle-selected>隐藏已选目标</button>
           <button type="button" role="menuitem" data-nju-grab-copy-diagnostic>复制脱敏诊断摘要</button>
           <button type="button" role="menuitem" data-nju-grab-reset-panel>重置面板位置和尺寸</button>
           <button type="button" role="menuitem" data-nju-grab-hide-panel>隐藏面板</button>
           <button type="button" role="menuitem" data-nju-grab-clear-targets class="is-destructive">清空全部监控目标</button>
           <button type="button" role="menuitem" data-nju-grab-disable-enhancements class="is-destructive">关闭选课页增强</button>
         </div>
      </div>
    </div>
    <div class="nju-grab-status-body" data-nju-grab-status-body hidden>
       <div class="nju-grab-status-metrics">
        <span><strong data-nju-grab-status-progress>0/0</strong><small>课程组</small></span>
        <span><strong data-nju-grab-status-round>0</strong><small>检测轮次</small></span>
         <span><strong data-nju-grab-status-channel>待命</strong><small>底层状态</small></span>
       </div>
       <div class="nju-grab-command-bar" data-nju-grab-command-bar>
          <button type="button" class="nju-grab-now-btn" data-nju-grab-run-now>立即检查</button>
          <label>间隔 <select data-nju-grab-interval aria-label="监控间隔">
            <option value="1000">1 秒</option><option value="2000">2 秒</option><option value="3000">3 秒</option><option value="5000">5 秒</option><option value="10000">10 秒</option><option value="30000">30 秒</option>
          </select></label>
         <span data-nju-grab-next-check>下次检查：—</span>
       </div>
       <div class="nju-grab-panel-feedback" data-nju-grab-panel-feedback hidden role="status"></div>
      <div class="nju-grab-missing-scopes" data-nju-grab-missing-scopes hidden></div>
      <div class="nju-grab-status-targets" data-nju-grab-status-targets></div>
      <div class="nju-grab-remove-confirm" data-nju-grab-remove-confirm hidden>
        <span data-nju-grab-remove-message>移除目标需要先停止全部监控。</span>
        <button type="button" data-nju-grab-remove-cancel>取消</button>
        <button type="button" data-nju-grab-remove-stop>停止并移除</button>
      </div>
    </div>`;
  let wasDragged = false;
  let isDragging = false;
  let startX = 0, startY = 0;
  const savedWidth = readGrabPanelPreference(GRAB_PANEL_WIDTH_KEY);
  const savedHeight = readGrabPanelPreference(GRAB_PANEL_HEIGHT_KEY);
  const viewportHeightOnLoad = Number(globalThis.innerHeight) || 800;
  const maxSafeHeightOnLoad = Math.max(120, viewportHeightOnLoad - 36);
  if (savedWidth) panel.style.setProperty('--nju-panel-width', savedWidth + 'px');
  if (savedHeight) {
    const numHeight = Number(savedHeight);
    if (!Number.isNaN(numHeight)) {
      const clampedHeight = Math.max(120, Math.min(maxSafeHeightOnLoad, numHeight));
      panel.style.setProperty('--nju-panel-height', clampedHeight + 'px');
      if (clampedHeight !== numHeight) {
        writeGrabPanelPreference(GRAB_PANEL_HEIGHT_KEY, clampedHeight);
      }
    } else if (savedHeight === '90vh') {
      panel.style.setProperty('--nju-panel-height', '90vh');
    }
  }

  panel.addEventListener('pointerdown', e => {
    const resizeHandle = e.target.closest('[data-resize]');
    if (!resizeHandle) return;

    e.preventDefault();
    e.stopPropagation();

    const type = resizeHandle.dataset.resize;
    const initialWidth = panel.offsetWidth;
    const initialHeight = panel.offsetHeight;
    
    // Check for double click on top handle
    if (type === 'top') {
      const now = Date.now();
      if (panel.dataset.lastTopClick && (now - Number(panel.dataset.lastTopClick)) < 300) {
        const isExpanded = typeof panel.style?.getPropertyValue === 'function'
          ? panel.style.getPropertyValue('--nju-panel-height') === '90vh'
          : panel.style?.['--nju-panel-height'] === '90vh';
        if (isExpanded) {
          panel.style.setProperty('--nju-panel-height', 'auto');
        } else {
          panel.style.setProperty('--nju-panel-height', '90vh');
          if (grabPanelTranslateY < 0) {
            grabPanelTranslateY = 0;
            panel.style.transform = (grabPanelTranslateX === 0) ? '' : `translate3d(${grabPanelTranslateX}px, 0px, 0)`;
          }
        }
        removeGrabPanelPreference(GRAB_PANEL_HEIGHT_KEY);
        if (!isExpanded && !grabPageStatusExpanded) {
          setGrabPageStatusExpanded(true);
        }
        panel.dataset.lastTopClick = '0';
        clampGrabPanelToBounds(panel);
        return;
      }
      panel.dataset.lastTopClick = String(now);
    }
    
    // Check for double click on left handle to toggle Mini Mode
    if (type === 'left') {
      const now = Date.now();
      if (panel.dataset.lastLeftClick && (now - Number(panel.dataset.lastLeftClick)) < 300) {
        setGrabPanelMiniMode(panel, !panel.classList.contains('is-mini'), { dismissTutorial: true });
        panel.dataset.lastLeftClick = '0';
        return;
      }
      panel.dataset.lastLeftClick = String(now);
    }

    const startX = e.clientX;
    const startY = e.clientY;
    
    const initialRect = panel.getBoundingClientRect();
    const currentViewportHeight = Number(globalThis.innerHeight) || 800;
    const currentViewportWidth = Number(globalThis.innerWidth) || 1200;
    const maxTopResizeHeight = Math.max(120, Math.min(currentViewportHeight - 24, Math.floor(initialRect.bottom - 12)));
    const maxLeftResizeWidth = Math.max(340, Math.min(800, Math.floor(initialRect.right - 12)));

    panel.setPointerCapture(e.pointerId);
    
    const onPointerMove = moveEvent => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      
      if (type === 'left') {
        const newWidth = Math.max(340, Math.min(maxLeftResizeWidth, initialWidth - dx));
        panel.style.setProperty('--nju-panel-width', newWidth + 'px');
        writeGrabPanelPreference(GRAB_PANEL_WIDTH_KEY, newWidth);
      }
      
      if (type === 'top') {
        const newHeight = Math.max(120, Math.min(maxTopResizeHeight, initialHeight - dy));
        panel.style.setProperty('--nju-panel-height', newHeight + 'px');
        writeGrabPanelPreference(GRAB_PANEL_HEIGHT_KEY, newHeight);
        
        if (!grabPageStatusExpanded && newHeight > 100) {
          setGrabPageStatusExpanded(true);
        }
      }
    };
    
    const onPointerUp = () => {
      panel.releasePointerCapture(e.pointerId);
      panel.removeEventListener('pointermove', onPointerMove);
      panel.removeEventListener('pointerup', onPointerUp);
      panel.removeEventListener('pointercancel', onPointerUp);
      clampGrabPanelToBounds(panel);
    };
    
    panel.addEventListener('pointermove', onPointerMove);
    panel.addEventListener('pointerup', onPointerUp);
    panel.addEventListener('pointercancel', onPointerUp);
  });

  const head = panel.querySelector('.nju-grab-status-head');
  head.addEventListener('pointerdown', e => {
    const isControlBtn = !!e.target.closest('button:not(.nju-grab-status-toggle)');
    if (isControlBtn) return;

    isDragging = false;
    wasDragged = false;
    startX = e.clientX - grabPanelTranslateX;
    startY = e.clientY - grabPanelTranslateY;
    head.setPointerCapture(e.pointerId);

    const rect = panel.getBoundingClientRect();
    const baseLeft = rect.left - grabPanelTranslateX;
    const baseTop = rect.top - grabPanelTranslateY;
    const baseWidth = rect.width;

    // Bounds constraints
    const minDy = -baseTop + 12;
    const maxDy = window.innerHeight - 40 - baseTop;
    const maxDx = window.innerWidth - 40 - baseLeft;
    const minDx = 40 - baseWidth - baseLeft;

    const onPointerMove = moveEvent => {
      let rawDx = moveEvent.clientX - startX;
      let rawDy = moveEvent.clientY - startY;

      const dx = Math.max(minDx, Math.min(rawDx, maxDx));
      const dy = Math.max(minDy, Math.min(rawDy, maxDy));

      if (!isDragging && (Math.abs(dx - grabPanelTranslateX) > 3 || Math.abs(dy - grabPanelTranslateY) > 3)) {
        isDragging = true;
        wasDragged = true;
        panel.style.transition = 'none';
      }
      if (isDragging) {
        grabPanelTranslateX = dx;
        grabPanelTranslateY = dy;
        panel.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
      }
    };

    const onPointerUp = upEvent => {
      head.releasePointerCapture(e.pointerId);
      head.removeEventListener('pointermove', onPointerMove);
      head.removeEventListener('pointerup', onPointerUp);
      head.removeEventListener('pointercancel', onPointerUp);

      if (isDragging) {
        panel.style.transition = '';
        setTimeout(() => wasDragged = false, 150);
        clampGrabPanelToBounds(panel);
      }
    };

    head.addEventListener('pointermove', onPointerMove);
    head.addEventListener('pointerup', onPointerUp);
    head.addEventListener('pointercancel', onPointerUp);
  });

  const toggleGrabPageStatusPanel = event => {
    event.preventDefault();
    event.stopPropagation();
    if (wasDragged) return;
    if (panel.classList.contains('is-mini')) {
      setGrabPanelMiniMode(panel, false);
      return;
    }
    setGrabPageStatusExpanded(!grabPageStatusExpanded);
  };
  panel.querySelector('[data-nju-grab-status-toggle]')?.addEventListener('click', toggleGrabPageStatusPanel);
  head.addEventListener('click', event => {
    // Pointer capture during header dragging can retarget an otherwise ordinary
    // toggle click to the header itself. Keep that no-drag click actionable.
    if (event.target === head) toggleGrabPageStatusPanel(event);
  });
  panel.querySelector('.nju-grab-resize-handle-l')?.addEventListener('keydown', event => {
    if (!['Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    setGrabPanelMiniMode(panel, true, { dismissTutorial: true });
    panel.querySelector('[data-nju-grab-status-toggle]')?.focus?.();
  });
  panel.querySelector('[data-nju-grab-control]')?.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    const currentState = latestGrabPageState || getStateSnapshot();
    const isRunning = Boolean(currentState?.running);
    if (isRunning || isGrabAuthRecoveryActive(currentState)) {
      stopGrab();
      renderGrabPageStatus(getStateSnapshot());
    } else {
      chrome.storage.local.get([GRAB_TASK_CONFIG_KEY, 'nju_grab_courses', 'nju_grab_interval']).then(stored => {
        const config = grabTaskModel.normalizeTaskConfig(stored[GRAB_TASK_CONFIG_KEY], {
          legacyCourseText: stored.nju_grab_courses,
          intervalMs: stored.nju_grab_interval
        });
        const interval = Number(stored.nju_grab_interval) || config.intervalMs || 5000;
        if (config.targets.length === 0) {
          showGrabPanelFeedback('请先添加课程目标', 'warning');
          return;
        }
        startGrab(config, interval);
        renderGrabPageStatus(getStateSnapshot());
      }).catch(error => {
        showGrabPanelFeedback(`启动失败：${error?.message || '未知错误'}`, 'danger');
      });
    }
  });
  panel.querySelector('[data-nju-grab-run-now]')?.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    const result = runNowGrab();
    if (result?.message) showGrabPanelFeedback(result.message, result.ok ? 'success' : 'warning');
  });
  panel.querySelector('[data-nju-grab-interval]')?.addEventListener('change', async event => {
    const select = event.target;
    const currentState = latestGrabPageState || getStateSnapshot();
    if (!isGrabPanelEditableStopped(currentState)) {
      select.value = String(currentState.interval || 5000);
      showGrabPanelFeedback(currentState?.authRecovery?.pending || currentState?.phase === 'PAUSED_AUTH'
        ? '登录恢复中不能修改监控间隔' : '运行中不能修改监控间隔', 'warning');
      return;
    }
    try {
      const interval = await persistGrabInterval(select.value);
      showGrabPanelFeedback(`已保存监控间隔：${formatGrabInterval(interval)}`, 'success');
    } catch (error) {
      showGrabPanelFeedback(`保存间隔失败：${error?.message || '未知错误'}`, 'danger');
    }
  });
  const moreButton = panel.querySelector('[data-nju-grab-more]');
  const moreMenu = panel.querySelector('[data-nju-grab-more-menu]');
  grabMoreButton = moreButton;
  grabMoreMenu = moreMenu;
  const closeMoreMenu = ({ restoreFocus = false } = {}) => {
    if (!moreMenu) return;
    moreMenu.hidden = true;
    moreButton?.setAttribute('aria-expanded', 'false');
    if (restoreFocus) moreButton?.focus?.();
  };
  moreButton?.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    if (!moreMenu) return;
    if (moreMenu.hidden) closeGrabTargetMenuPortal();
    moreMenu.hidden = !moreMenu.hidden;
    moreButton.setAttribute('aria-expanded', String(!moreMenu.hidden));
    if (!moreMenu.hidden) {
      const mountRoot = ensureGrabRadarMountRoot() || document.body;
      if (mountRoot && moreMenu.parentElement !== mountRoot && moreMenu.parentNode !== mountRoot) {
        mountRoot.appendChild(moreMenu);
      }
      const rect = moreButton.getBoundingClientRect?.();
      if (rect) {
        const viewportHeight = Number(globalThis.innerHeight) || 800;
        const viewportWidth = Number(globalThis.innerWidth) || 1200;
        const menuHeight = 260;
        const menuWidth = 210;
        moreMenu.style.top = `${Math.max(8, rect.bottom + menuHeight > viewportHeight ? rect.top - menuHeight - 4 : rect.bottom + 4)}px`;
        moreMenu.style.left = `${Math.max(8, Math.min(viewportWidth - menuWidth - 8, rect.right - menuWidth))}px`;
      }
    }
    if (!moreMenu.hidden) moreMenu.querySelector('[role="menuitem"]')?.focus?.();
  });
  panel.querySelector('[data-nju-grab-import-favorites]')?.addEventListener('click', async () => {
    closeMoreMenu();
    const activeScope = typeof getCurrentPageQueryScope === 'function'
      ? getCurrentPageQueryScope()
      : currentCourseQueryScope(document.body);
    if (!isGrabPanelEditableStopped(latestGrabPageState || getStateSnapshot())
      || normalizeCourseScope(activeScope) !== 'SC') {
      showGrabPanelFeedback('仅可在停止态的收藏页导入课程', 'warning');
      return;
    }
    try {
      const result = await importFavoriteCourseTargets();
      showGrabPanelFeedback(result?.message || (result?.ok ? '已导入当前收藏课程' : '导入收藏课程失败'), result?.ok ? 'success' : 'danger');
    } catch (error) {
      showGrabPanelFeedback(`导入失败：${error?.message || '未知错误'}`, 'danger');
    }
  });
  panel.querySelector('[data-nju-grab-toggle-selected]')?.addEventListener('click', () => {
    grabPanelHideSelected = !grabPanelHideSelected;
    writeGrabPanelPreference(GRAB_PANEL_HIDE_SELECTED_KEY, grabPanelHideSelected);
    closeMoreMenu();
    renderGrabPageStatus(latestGrabPageState || {});
  });
  panel.querySelector('[data-nju-grab-copy-diagnostic]')?.addEventListener('click', () => {
    closeMoreMenu();
    void copyGrabDiagnosticSummary();
  });
  panel.querySelector('[data-nju-grab-reset-panel]')?.addEventListener('click', () => {
    closeMoreMenu();
    grabPanelTranslateX = 0;
    grabPanelTranslateY = 0;
    wasDragged = false;
    isDragging = false;
    resetGrabPanelPositionAndSize(panel);
  });
  panel.querySelector('[data-nju-grab-clear-targets]')?.addEventListener('click', () => {
    closeMoreMenu();
    requestClearAllGrabTargets();
  });
  panel.querySelector('[data-nju-grab-disable-enhancements]')?.addEventListener('click', () => {
    closeMoreMenu();
    void setGrabPageEnhancementsEnabled(false);
  });
  panel.querySelector('[data-nju-grab-hide-panel]')?.addEventListener('click', () => {
    closeMoreMenu();
    hideGrabPageStatusPanel();
  });
  const dismissPointerdown = event => {
    if (moreMenu && !moreMenu.hidden
      && !eventTargetsSelector(event, '.nju-grab-more-btn')
      && !eventTargetsSelector(event, '.nju-grab-more-menu')) {
      closeMoreMenu();
    }
    if (openGrabTargetMenu
      && !eventTargetsSelector(event, '.nju-grab-target-actions')
      && !eventTargetsSelector(event, '.nju-grab-target-menu')) {
      closeGrabTargetMenuPortal();
    }
  };
  const dismissKeydown = event => {
    if (event.key === 'Escape') {
      closeMoreMenu({ restoreFocus: true });
      closeGrabTargetMenuPortal({ restoreFocus: true });
    }
  };
  const dismissFloatingMenus = () => {
    closeMoreMenu();
    closeGrabTargetMenuPortal();
  };
  const onWindowResize = () => {
    dismissFloatingMenus();
    clampGrabPanelToBounds(panel);
  };
  if (typeof globalThis.window?.addEventListener === 'function') {
    globalThis.window.addEventListener('scroll', dismissFloatingMenus, true);
    globalThis.window.addEventListener('resize', onWindowResize);
  }
  document.addEventListener('pointerdown', dismissPointerdown);
  document.addEventListener('keydown', dismissKeydown);
  grabPanelDismissHandlers = { pointerdown: dismissPointerdown, keydown: dismissKeydown, dismissFloatingMenus, onWindowResize };
  panel.querySelector('[data-nju-grab-status-close]')?.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    hideGrabPageStatusPanel();
  });
  panel.querySelector('[data-nju-grab-remove-cancel]')?.addEventListener('click', () => {
    if (pendingGrabRemoval?.processing) return;
    pendingGrabRemoval = null;
    pendingClearAllTargets = false;
    clearAllGrabTargetsStopped = false;
    const confirm = panel.querySelector('[data-nju-grab-remove-confirm]');
    if (confirm) confirm.hidden = true;
  });
  panel.querySelector('[data-nju-grab-remove-stop]')?.addEventListener('click', () => {
    void confirmGrabTargetRemoval();
  });
  const mountRoot = ensureGrabRadarMountRoot() || document.body;
  mountRoot.appendChild(panel);
  grabPageStatusPanel = panel;
  panel.querySelector('[data-nju-grab-status-close]')?.setAttribute('aria-label', '隐藏面板');
  panel.querySelector('[data-nju-grab-status-close]')?.setAttribute('title', '隐藏课程监控面板');
  setGrabPageStatusExpanded(grabPageStatusExpanded);

  if (!readGrabPanelPreference(GRAB_PANEL_MINI_TUTORIAL_KEY)) {
    const tooltip = document.createElement('div');
    tooltip.className = 'nju-grab-tutorial-tooltip';
    tooltip.setAttribute('role', 'status');
    tooltip.setAttribute('aria-label', '操作提示：连续点按两次左侧边缘，可以把课程雷达收成胶囊');
    const gesture = document.createElement('span');
    gesture.className = 'nju-grab-tutorial-gesture';
    gesture.setAttribute('aria-hidden', 'true');
    gesture.append(
      Object.assign(document.createElement('span'), { className: 'nju-grab-tutorial-panel-shape' }),
      Object.assign(document.createElement('span'), { className: 'nju-grab-tutorial-taps' })
    );
    const copy = document.createElement('span');
    copy.className = 'nju-grab-tutorial-copy';
    copy.innerHTML = '<strong>双击左侧边缘</strong><small>面板会收成胶囊</small>';
    tooltip.append(gesture, copy);
    panel.appendChild(tooltip);
    panel.classList.add('has-mini-tutorial');
    panel.querySelector('.nju-grab-resize-handle-l')?.classList.add('is-tutoring');
    tooltip.addEventListener('animationend', event => {
      if (event.target !== tooltip || event.animationName !== 'nju-grab-tutorial-coach') return;
      tooltip.remove();
      panel.classList.remove('has-mini-tutorial');
      panel.querySelector('.nju-grab-resize-handle-l')?.classList.remove('is-tutoring');
    });
  }

  clampGrabPanelToBounds(panel);
  return panel;
}

function renderGrabPageStatus(state) {
  latestGrabPageState = state && typeof state === 'object' ? state : null;
  const source = latestGrabPageState || {};
  const missingScopes = missingCourseScopesForState(source);
  if (!grabPageEnhancementsEnabled) {
    removeGrabPageEnhancements();
    if (source.running && missingScopes.size > 0) {
      scheduleAutomaticCourseScopeNavigation(missingScopes);
    } else {
      invalidateAutomaticCourseScopeNavigation();
    }
    return;
  }
  const panel = ensureGrabPageStatusPanel();
  if (!panel) {
    if (source.running && missingScopes.size > 0) {
      scheduleAutomaticCourseScopeNavigation(missingScopes);
    } else {
      invalidateAutomaticCourseScopeNavigation();
    }
    return;
  }
  const currentTime = Date.now();
  const summary = grabPageSummaryPresentation(source, currentTime);
  const runId = Math.max(0, Number(source.runId) || 0);
  if (source.running && runId > 0 && grabPageStatusAutoExpandedRunId !== runId) {
    grabPageStatusAutoExpandedRunId = runId;
    setGrabPageStatusExpanded(true);
  }
  panel.dataset.tone = summary.tone;
  panel.classList.toggle('is-scanning', Boolean(source.running && source.inFlight));
  panel.querySelector('[data-nju-grab-status-title]').textContent = summary.title;
  panel.querySelector('[data-nju-grab-status-subtitle]').textContent = summary.subtitle;

  const runtimeSnapshotTargets = Array.isArray(source.configuredTargets)
    ? source.configuredTargets : [];
  const isTerminalSnapshot = ['COMPLETED', 'FAILED'].includes(source.phase);
  const useRuntimeConfig = isGrabAuthRecoveryActive(source) || Boolean(source.running)
    || (isTerminalSnapshot && runtimeSnapshotTargets.length > 0
      && grabTargetIdSetMatches(runtimeSnapshotTargets, configuredGrabTargets));

  const controlBtn = panel.querySelector('[data-nju-grab-control]');
  if (controlBtn) {
    if (source.running || isGrabAuthRecoveryActive(source)) {
      controlBtn.textContent = source.running ? '停止' : '停止恢复';
      controlBtn.setAttribute('aria-label', source.running ? '停止监控' : '停止登录恢复');
      controlBtn.className = 'nju-grab-control-btn is-running';
    } else {
      controlBtn.textContent = '开始监控';
      controlBtn.setAttribute('aria-label', '开始监控');
      controlBtn.className = 'nju-grab-control-btn';
    }
  }

  const runNowButton = panel.querySelector('[data-nju-grab-run-now]');
  if (runNowButton) {
    const retryingAllTargets = Number(source.retryingTargetCount) > 0
      && Number(source.retryingTargetCount) >= Math.max(1, Number(source.remainingTargets?.length) || Number(source.initialTargetCount) || 1)
      && Number(source.nextRetryAt) > currentTime;
    const globallyBackingOff = Number(source.globalRetryAt) > currentTime;
    const blocked = source.inFlight || globallyBackingOff || retryingAllTargets;
    runNowButton.hidden = !source.running;
    runNowButton.disabled = blocked;
    runNowButton.textContent = source.inFlight ? '正在检查'
      : globallyBackingOff || retryingAllTargets ? '退避中'
        : '立即检查';
    runNowButton.title = source.inFlight ? '正在检查课程，请稍候'
      : globallyBackingOff ? '课程查询正在退避，请稍候'
        : retryingAllTargets ? '所有目标都在等待重试，请稍候'
          : '立即检查一轮课程';
  }
  const intervalSelect = panel.querySelector('[data-nju-grab-interval]');
  if (intervalSelect) {
    const interval = source.running ? Number(source.interval) || configuredGrabInterval : configuredGrabInterval;
    const intervalIsPreset = GRAB_INTERVAL_PRESETS.includes(interval);
    if (!intervalIsPreset) {
      let currentOption = intervalSelect.querySelector('[data-nju-grab-current-interval]');
      if (!currentOption && typeof document.createElement === 'function') {
        currentOption = document.createElement('option');
        currentOption.setAttribute('data-nju-grab-current-interval', 'true');
        currentOption.disabled = true;
        intervalSelect.appendChild(currentOption);
      }
      if (currentOption) {
        currentOption.value = String(interval);
        currentOption.textContent = `当前值 ${formatGrabInterval(interval)}`;
      }
    } else {
      intervalSelect.querySelector('[data-nju-grab-current-interval]')?.remove?.();
    }
    intervalSelect.value = String(intervalIsPreset ? interval : Math.max(0, interval));
    intervalSelect.disabled = !isGrabPanelEditableStopped(source);
  }
  const nextCheck = panel.querySelector('[data-nju-grab-next-check]');
  if (nextCheck) {
    const nextTimestamp = Math.max(Number(source.globalRetryAt) || 0, Number(source.nextRetryAt) || 0, Number(source.nextRunAt) || 0);
    const seconds = nextTimestamp > currentTime ? Math.max(1, Math.ceil((nextTimestamp - currentTime) / 1000)) : 0;
    const retryingAllTargets = Number(source.retryingTargetCount) > 0
      && Number(source.retryingTargetCount) >= Math.max(1, Number(source.remainingTargets?.length) || Number(source.initialTargetCount) || 1)
      && Number(source.nextRetryAt) > currentTime;
    nextCheck.textContent = source.inFlight ? '正在检查…'
      : Number(source.globalRetryAt) > currentTime ? `退避中 · ${seconds}s 后恢复`
        : retryingAllTargets ? `全体退避中 · ${seconds}s 后恢复`
        : source.phase === 'PAUSED_AUTH' ? '等待登录恢复'
          : seconds > 0 ? `下次检查：${seconds}s 后` : source.running ? '下次检查：准备中' : '下次检查：启动后检查';
  }
  const menuRoot = grabMoreMenu || panel.querySelector('[data-nju-grab-more-menu]');
  const importButton = menuRoot?.querySelector?.('[data-nju-grab-import-favorites]');
  if (importButton) {
    const activeScope = typeof getCurrentPageQueryScope === 'function'
      ? getCurrentPageQueryScope()
      : currentCourseQueryScope(document.body);
    const isFavoriteScope = normalizeCourseScope(activeScope) === 'SC';
    importButton.hidden = !isFavoriteScope;
    importButton.disabled = !isGrabPanelEditableStopped(source) || !isFavoriteScope;
  }
  const toggleSelected = menuRoot?.querySelector?.('[data-nju-grab-toggle-selected]');
  if (toggleSelected) toggleSelected.textContent = grabPanelHideSelected ? '显示已选目标' : '隐藏已选目标';

  const configuredGroupCount = configuredGrabGroups.length || configuredGrabTargets.length;
  const totalGroups = Math.max(0, useRuntimeConfig
    ? Number(source.totalGroups) || configuredGroupCount
    : configuredGroupCount);
  const completedGroups = useRuntimeConfig
    ? Math.min(totalGroups, Math.max(0, Number(source.completedGroups) || 0)) : 0;
  const authView = grabAuthPresentation.present(source, { groupCount: totalGroups });
  panel.querySelector('[data-nju-grab-status-progress]').textContent = `${completedGroups}/${totalGroups}`;
  panel.querySelector('[data-nju-grab-status-round]').textContent = String(Math.max(0, Number(source.round) || 0));
  panel.querySelector('[data-nju-grab-status-channel]').textContent = grabPageScanLabel(source.lastScan)
    .replace(' · ', ' / ');

  const runtimeTargets = useRuntimeConfig && runtimeSnapshotTargets.length > 0
    ? runtimeSnapshotTargets : configuredGrabTargets;

  const scopesContainer = panel.querySelector('[data-nju-grab-missing-scopes]');
  const hasMissingScope = missingScopes.size > 0;
  
  if (source.running) {
    if (hasMissingScope) {
      const scopeKey = Array.from(missingScopes).sort().join(',');
      
      clearNativeCourseTabHighlights();
      missingScopes.forEach(scope => highlightNativeCourseTab(scope));
      
      if (scopesContainer.dataset.scopeKey !== scopeKey) {
        scopesContainer.dataset.scopeKey = scopeKey;
        scopesContainer.replaceChildren();
        missingScopes.forEach(scope => {
          const displayScope = courseScopeLabel(scope);
          const btn = document.createElement('button');
          btn.className = 'nju-grab-quick-jump-btn';
          btn.type = 'button';
          // 使用纯 DOM API 构造图标与文本节点，避免页面来源的分类名拼入 innerHTML 引发 DOM XSS。
          if (typeof document.createElementNS === 'function') {
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            svg.setAttribute('viewBox', '0 0 24 24');
            svg.setAttribute('width', '14');
            svg.setAttribute('height', '14');
            svg.setAttribute('fill', 'none');
            svg.setAttribute('stroke', 'currentColor');
            svg.setAttribute('stroke-width', '2');
            svg.setAttribute('stroke-linecap', 'round');
            svg.setAttribute('stroke-linejoin', 'round');
            svg.setAttribute('aria-hidden', 'true');
            svg.style.cssText = 'margin-right: 4px; display: inline-block; vertical-align: middle; margin-top: -2px;';
            const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            path.setAttribute('d', 'M5 12h14M12 5l7 7-7 7');
            svg.appendChild(path);
            btn.appendChild(svg);
          }
          const labelSpan = document.createElement('span');
          labelSpan.textContent = `切至「${displayScope}」`;
          btn.appendChild(labelSpan);

          btn.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            jumpToCourseTab(scope, true);
          });
          scopesContainer.appendChild(btn);
        });
      }
    }
  }
  
  if (!hasMissingScope) {
    clearNativeCourseTabHighlights();
    delete scopesContainer.dataset.scopeKey;
    scopesContainer.replaceChildren();
  }
  scopesContainer.hidden = !hasMissingScope;
  if (source.running && hasMissingScope) {
    scheduleAutomaticCourseScopeNavigation(missingScopes);
  } else {
    invalidateAutomaticCourseScopeNavigation();
  }

  const targetContainer = panel.querySelector('[data-nju-grab-status-targets]');
  targetContainer.replaceChildren();
  const visibleRuntimeTargets = runtimeTargets.filter(target => !(grabPanelHideSelected && isGrabSelectedTarget(target, source)));
  if (visibleRuntimeTargets.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'nju-grab-status-empty';
    empty.textContent = grabPanelHideSelected && runtimeTargets.length > 0
      ? '已隐藏已选目标（监控配置未改变）。'
      : '在课程行点击“加入监控”，目标状态会显示在这里。';
    targetContainer.appendChild(empty);
  } else {
    for (const target of runtimeTargets) {
      const targetState = source.targetStates?.[target.targetId] || null;
      if (grabPanelHideSelected && isGrabSelectedTarget(target, source)) continue;
      const presentation = authView?.target || grabPageTargetPresentation(
        targetState,
        Boolean(source.running),
        { currentTime, nextRunAt: source.nextRunAt }
      );
      const item = document.createElement('div');
      item.className = 'nju-grab-status-target';
      item.dataset.tone = presentation.tone;
      item.dataset.targetId = target.targetId;
      const indicator = document.createElement('span');
      indicator.className = 'nju-grab-target-dot';
      indicator.setAttribute('aria-hidden', 'true');
      const copy = document.createElement('span');
      copy.className = 'nju-grab-target-copy';
      const name = document.createElement('strong');
      name.textContent = target.name || '教学班';

      const extraDetails = target.kind === 'KEYWORD' ? [
        target.filters?.teacher ? `教师 ${target.filters.teacher}` : '',
        target.filters?.time ? `时间 ${target.filters.time}` : '',
        target.filters?.campus ? `校区 ${target.filters.campus}` : ''
      ] : [
        target.teacher,
        target.time,
        target.campus,
        target.teachingClassNo && target.teachingClassNo.length <= 6 ? `班次 ${target.teachingClassNo}` : ''
      ];
      const extraText = extraDetails.filter(Boolean).join(' · ');
      
      const meta = document.createElement('span');
      meta.className = 'nju-grab-target-meta';
      meta.textContent = extraText || '暂无详细信息';
      
      const copyNodes = [name, meta];
      if (presentation.detail) {
        const statusText = document.createElement('span');
        statusText.className = 'nju-grab-target-status';
        statusText.textContent = presentation.detail;
        
        if (presentation.label === '等待分类' || presentation.label === '跨页待查' || presentation.label === '切页提交') {
          item.style.cursor = 'pointer';
          item.title = '点击尝试自动切换到目标分类';
          statusText.style.textDecoration = 'underline';
          statusText.style.textDecorationStyle = 'dashed';
          item.addEventListener('click', (e) => {
              if (e.target.closest('.nju-grab-target-remove')) return;
              let scope = target.queryScope || target.teachingClassType;
              if (!scope) return;
              jumpToCourseTab(scope, true);
          });
        }
        copyNodes.push(statusText);
      }
      copy.append(...copyNodes);
      const badge = document.createElement('span');
      badge.className = 'nju-grab-target-badge';
      badge.textContent = presentation.label;
       const targetMenuButton = document.createElement('button');
       targetMenuButton.type = 'button';
       targetMenuButton.className = 'nju-grab-target-menu-trigger';
       targetMenuButton.textContent = '•••';
       targetMenuButton.title = '目标操作';
       targetMenuButton.setAttribute('aria-label', `目标操作：${grabTaskModel.targetLabel(target)}`);
       targetMenuButton.setAttribute('aria-expanded', 'false');
       targetMenuButton.setAttribute('aria-haspopup', 'menu');
        targetMenuButton.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          if (openGrabTargetMenuTrigger === targetMenuButton) {
            closeGrabTargetMenuPortal({ restoreFocus: true });
            return;
          }
          openGrabTargetMenuPortal(target, targetMenuButton);
        });
        // Keep a hidden semantic fallback for keyboard/legacy integrations;
        // the visible row action is always the explicit ••• menu above.
        const semanticRemove = document.createElement('button');
        semanticRemove.type = 'button';
        semanticRemove.className = 'nju-grab-target-remove';
        semanticRemove.hidden = true;
        semanticRemove.textContent = '移除监控';
        semanticRemove.setAttribute('aria-label', `移除监控目标：${grabTaskModel.targetLabel(target)}`);
        semanticRemove.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          requestGrabTargetRemoval(target, semanticRemove);
        });
        const actions = document.createElement('div');
        actions.className = 'nju-grab-target-actions';
        actions.append(badge, targetMenuButton, semanticRemove);
      item.append(indicator, copy, actions);
      targetContainer.appendChild(item);
    }
  }

  scheduleGrabCountdownTick(panel, source, currentTime);
  scheduleCourseTargetDecoration();
  clampGrabPanelToBounds(panel);
}

// 轻量倒计时更新：每秒仅原地刷新倒计时文本和按钮退避态，不销毁目标列表、不重扫课程行、不触发 reflow。
function updateGrabPageCountdown(panel, source) {
  if (!panel || !panel.isConnected || !source) return;
  const currentTime = Date.now();
  const nextTimestamp = Math.max(
    Number(source.globalRetryAt) || 0,
    Number(source.nextRetryAt) || 0,
    Number(source.nextRunAt) || 0
  );
  const seconds = nextTimestamp > currentTime ? Math.max(1, Math.ceil((nextTimestamp - currentTime) / 1000)) : 0;
  const retryingAllTargets = Number(source.retryingTargetCount) > 0
    && Number(source.retryingTargetCount) >= Math.max(1, Number(source.remainingTargets?.length) || Number(source.initialTargetCount) || 1)
    && Number(source.nextRetryAt) > currentTime;
  const globallyBackingOff = Number(source.globalRetryAt) > currentTime;

  const runNowButton = panel.querySelector?.('[data-nju-grab-run-now]');
  if (runNowButton) {
    const blocked = source.inFlight || globallyBackingOff || retryingAllTargets;
    runNowButton.disabled = blocked;
    runNowButton.textContent = source.inFlight ? '正在检查'
      : globallyBackingOff || retryingAllTargets ? '退避中'
        : '立即检查';
  }

  const nextCheck = panel.querySelector?.('[data-nju-grab-next-check]');
  if (nextCheck) {
    const nextText = source.inFlight ? '正在检查…'
      : globallyBackingOff ? `退避中 · ${seconds}s 后恢复`
        : retryingAllTargets ? `全体退避中 · ${seconds}s 后恢复`
          : source.phase === 'PAUSED_AUTH' ? '等待登录恢复'
            : seconds > 0 ? `下次检查：${seconds}s 后` : source.running ? '下次检查：准备中' : '下次检查：启动后检查';
    if (nextCheck.textContent !== nextText) nextCheck.textContent = nextText;
  }

  const authView = grabAuthPresentation.present(source, { groupCount: Number(source.totalGroups) || 0 });
  if (!authView && typeof panel.querySelectorAll === 'function') {
    for (const item of panel.querySelectorAll('.nju-grab-status-target[data-target-id]')) {
      const targetId = item.dataset?.targetId;
      if (!targetId) continue;
      const targetState = source.targetStates?.[targetId] || null;
      if (!targetState) continue;
      const presentation = grabPageTargetPresentation(
        targetState,
        Boolean(source.running),
        { currentTime, nextRunAt: source.nextRunAt }
      );
      const statusNode = item.querySelector?.('.nju-grab-target-status');
      if (statusNode && presentation.detail && statusNode.textContent !== presentation.detail) {
        statusNode.textContent = presentation.detail;
      }
    }
  }

  scheduleGrabCountdownTick(panel, source, currentTime);
}

function scheduleGrabCountdownTick(panel, source, currentTime = Date.now()) {
  if (grabPageStatusTimer) clearTimeout(grabPageStatusTimer);
  grabPageStatusTimer = null;
  const nextTimestamp = Math.max(
    Number(source?.globalRetryAt) || 0,
    Number(source?.nextRetryAt) || 0,
    Number(source?.nextRunAt) || 0
  );
  if (source?.running && nextTimestamp > currentTime) {
    grabPageStatusTimer = setTimeout(() => {
      updateGrabPageCountdown(grabPageStatusPanel, latestGrabPageState);
    }, 1000);
  }
}

function clearNativeCourseTabHighlights() {
  document.querySelectorAll('.nju-grab-native-glow').forEach(el => el.classList.remove('nju-grab-native-glow'));
}

function syncGrabActionBadge(state) {
  if (!chrome?.runtime?.sendMessage) return;
  const source = state && typeof state === 'object' ? state : {};
  const remainingCount = Array.isArray(source.remainingTargets) ? source.remainingTargets.length : 0;
  const selectedCount = Array.isArray(source.successTargets) ? source.successTargets.length : 0;
  const badgeKey = [
    source.phase || '',
    source.authRecovery?.pending ? '1' : '0',
    source.authRecovery?.stage || '',
    source.running ? '1' : '0',
    remainingCount,
    selectedCount
  ].join('|');
  if (badgeKey === lastSyncedBadgeKey) return;
  lastSyncedBadgeKey = badgeKey;
  try {
    chrome.runtime.sendMessage({
      action: 'syncActionBadge',
      grabState: {
        phase: source.phase || '',
        running: Boolean(source.running),
        remainingCount,
        selectedCount,
        authRecovery: source.authRecovery
          ? { pending: Boolean(source.authRecovery.pending), stage: source.authRecovery.stage || '' }
          : null
      }
    })?.catch?.(() => {});
  } catch {
    // Badge sync is best-effort.
  }
}

function updateGrabPageStatus(state) {
  syncGrabActionBadge(state);
  try {
    renderGrabPageStatus(state);
    grabPageStatusErrorReported = false;
  } catch (error) {
    if (!grabPageStatusErrorReported) {
      grabPageStatusErrorReported = true;
      console.warn('[AutoGrab] 页面状态面板更新失败，抢课任务继续运行', error);
    }
  }
}

let pendingClearAllTargets = false;
let clearAllGrabTargetsStopped = false;

function requestClearAllGrabTargets() {
  if (configuredGrabTargets.length === 0) {
    showGrabPanelFeedback('当前没有配置任何监控目标', 'warning');
    return;
  }
  const state = typeof getStateSnapshot === 'function' ? getStateSnapshot() : latestGrabPageState;
  const isRunning = Boolean(state?.running || state?.authRecovery?.pending);
  const panel = ensureGrabPageStatusPanel();
  revealGrabPageStatusPanel();
  const confirm = panel?.querySelector?.('[data-nju-grab-remove-confirm]');
  if (confirm) {
    pendingClearAllTargets = true;
    clearAllGrabTargetsStopped = false;
    pendingGrabRemoval = null;
    confirm.hidden = false;
    const count = configuredGrabTargets.length;
    confirm.querySelector('[data-nju-grab-remove-message]').textContent = isRunning
      ? `清空全部 ${count} 门课程目标需要先停止全部监控。`
      : `确定要清空全部 ${count} 门监控目标吗？`;
    const stopButton = confirm.querySelector('[data-nju-grab-remove-stop]');
    if (stopButton) {
      stopButton.disabled = false;
      stopButton.textContent = isRunning ? '停止并清空全部' : '确定清空';
    }
    setGrabPageStatusExpanded(true);
    confirm.querySelector('[data-nju-grab-remove-cancel]')?.focus?.();
  }
}

async function clearAllConfiguredGrabTargets() {
  try {
    if (globalThis.NjuGrabConfigStore?.mutateViaRuntime) {
      const result = await globalThis.NjuGrabConfigStore.mutateViaRuntime({ op: 'clearAll' });
      if (!result?.ok) throw new Error(result?.message || '清空失败');
    } else {
      const stored = await chrome.storage.local.get([
        GRAB_TASK_CONFIG_KEY,
        'nju_grab_courses',
        'nju_grab_interval',
        PUBLIC_FAVORITE_TIP_SEEN_KEY
      ]);
      const current = grabTaskModel.normalizeTaskConfig(stored[GRAB_TASK_CONFIG_KEY], {
        legacyCourseText: stored.nju_grab_courses,
        intervalMs: stored.nju_grab_interval
      });
      const next = grabTaskModel.clearTaskConfig
        ? grabTaskModel.clearTaskConfig(current)
        : grabTaskModel.normalizeTaskConfig({
            ...current,
            groups: [],
            targets: [],
            updatedAt: Date.now()
          });
      await chrome.storage.local.set({
        [GRAB_TASK_CONFIG_KEY]: next,
        nju_grab_courses: ''
      });
    }
    configuredGrabTargetIds = new Set();
    configuredGrabTargets = [];
    configuredGrabGroups = [];
    updateGrabPageStatus(latestGrabPageState || {});
    decorateCourseTargets();
    scheduleCourseTargetDecoration();
    if (typeof sendGrabRuntimeMessage === 'function') sendGrabRuntimeMessage({ action: 'grabTaskUpdated' });
    return { ok: true };
  } catch (error) {
    return { ok: false, message: error?.message || '清空失败' };
  }
}

function requestGrabTargetRemoval(target, button = null) {
  if (!target) return { ok: false, code: 'INVALID_TARGET' };
  const state = typeof getStateSnapshot === 'function' ? getStateSnapshot() : latestGrabPageState;
  if (state?.running || state?.authRecovery?.pending) {
    if (pendingGrabRemoval?.processing) return;
    pendingClearAllTargets = false;
    clearAllGrabTargetsStopped = false;
    pendingGrabRemoval = { target, button, stopped: false, processing: false };
    const panel = ensureGrabPageStatusPanel();
    revealGrabPageStatusPanel();
    const confirm = panel?.querySelector?.('[data-nju-grab-remove-confirm]');
    if (confirm) {
      confirm.hidden = false;
      confirm.querySelector('[data-nju-grab-remove-message]').textContent = `移除“${target.name || '教学班'}”需要先停止全部监控。`;
      const stopButton = confirm.querySelector('[data-nju-grab-remove-stop]');
      if (stopButton) {
        stopButton.disabled = false;
        stopButton.textContent = '停止并移除';
      }
      setGrabPageStatusExpanded(true);
      confirm.querySelector('[data-nju-grab-remove-cancel]')?.focus?.();
    }
    return { ok: true, code: 'CONFIRM_REQUIRED' };
  }
  void removeConfiguredGrabTarget(target, button);
  return { ok: true, code: 'REMOVING' };
}

function updateGrabRemovalConfirmation({ hidden = false, message, error = false, processing = false, retry = false } = {}) {
  const confirm = grabPageStatusPanel?.querySelector?.('[data-nju-grab-remove-confirm]');
  if (!confirm) return;
  confirm.hidden = hidden;
  if (message) {
    const messageNode = confirm.querySelector('[data-nju-grab-remove-message]');
    if (messageNode) {
      messageNode.textContent = message;
      messageNode.classList?.toggle('is-error', Boolean(error));
    }
  }
  const stopButton = confirm.querySelector('[data-nju-grab-remove-stop]');
  if (stopButton) {
    stopButton.disabled = Boolean(processing);
    if (pendingClearAllTargets) {
      stopButton.textContent = processing ? '正在清空…' : retry ? '重试清空' : '停止并清空全部';
    } else {
      stopButton.textContent = processing ? '正在移除…' : retry ? '重试移除' : '停止并移除';
    }
  }
  const cancelButton = confirm.querySelector('[data-nju-grab-remove-cancel]');
  if (cancelButton) cancelButton.disabled = Boolean(processing);
  if (!hidden) setGrabPageStatusExpanded(true);
}

async function confirmGrabTargetRemoval() {
  if (pendingClearAllTargets) {
    updateGrabRemovalConfirmation({ processing: true });
    const state = typeof getStateSnapshot === 'function' ? getStateSnapshot() : latestGrabPageState;
    if (!clearAllGrabTargetsStopped && (state?.running || state?.authRecovery?.pending)) {
      stopGrab();
    }
    clearAllGrabTargetsStopped = true;
    const result = await clearAllConfiguredGrabTargets();
    if (result?.ok) {
      pendingClearAllTargets = false;
      clearAllGrabTargetsStopped = false;
      updateGrabRemovalConfirmation({ hidden: true });
      showGrabPanelFeedback('已清空全部监控目标', 'success');
    } else {
      updateGrabRemovalConfirmation({
        message: `清空失败：${result?.message || '保存失败'}`,
        error: true,
        retry: true
      });
    }
    return;
  }
  const pending = pendingGrabRemoval;
  if (!pending || pending.processing) return;
  pending.processing = true;
  updateGrabRemovalConfirmation({ processing: true });
  if (!pending.stopped) {
    stopGrab();
    pending.stopped = true;
  }
  const result = await removeConfiguredGrabTarget(pending.target, null);
  if (result?.ok) {
    pendingGrabRemoval = null;
    updateGrabRemovalConfirmation({ hidden: true });
    return;
  }
  pending.processing = false;
  updateGrabRemovalConfirmation({
    message: `停止成功，但移除“${pending.target.name || '教学班'}”保存失败：${result?.message || '保存失败'}`,
    error: true,
    retry: true
  });
}

function previousCourseRow(element) {
  if (element?.matches?.('.course-tr')) return element;
  let current = element?.closest?.('.course-jxb-container-tr, tr') || element;
  while (current) {
    current = current.previousElementSibling;
    if (current?.matches?.('.course-tr')) return current;
  }
  return element?.closest?.('.course-tr') || null;
}

function firstMetadataText(root, selectors) {
  for (const selector of selectors) {
    const element = root?.querySelector?.(selector);
    const value = element?.getAttribute?.('title') || elementText(element);
    if (value) return value;
  }
  return '';
}

function firstAttribute(elements, names) {
  for (const element of elements.filter(Boolean)) {
    for (const name of names) {
      const value = element.getAttribute?.(name);
      if (value && value !== 'undefined' && value !== 'null') return value;
    }
  }
  return '';
}

function targetFromCourseElement(element) {
  const idElement = element?.querySelector?.([
    '[data-tcid]',
    '[data-teachingclassid]',
    '[data-teaching-class-id]',
    '[data-jxbid]'
  ].join(','));
  const teachingClassId = extractTeachingClassId(element, idElement);
  if (!teachingClassId) return null;

  const courseRow = previousCourseRow(element) || element;
  const courseName = firstMetadataText(courseRow, [
    '.kcmc', '.cv-course-name', '.cv-kcmc', '[data-field="KCMC"]', '[class*="course-name"]'
  ]) || firstMetadataText(element, ['.kcmc', '.cv-course-name', '.cv-kcmc']);
  const courseNumber = extractCourseNumber(element, idElement) || extractCourseNumber(courseRow, idElement);
  const teachingClassNo = firstAttribute([element, idElement], [
    'data-teachingclassno', 'data-teaching-class-no', 'data-jxbh', 'data-class-number'
  ]) || firstMetadataText(element, ['.jxbh', '[data-field="JXBH"]', '[class*="class-number"]']);
  const courseId = firstAttribute([courseRow, element, idElement], [
    'data-courseid', 'data-course-id', 'data-kcid'
  ]);
  const typedChoiceElement = [...(element?.querySelectorAll?.('.cv-choice') || [])]
    .find(candidate => {
      const value = candidate.getAttribute?.('data-teachingclasstype');
      return value && value !== 'undefined' && value !== 'null';
    });
  const explicitTypeElement = [element, idElement].find(candidate => {
    const value = candidate?.getAttribute?.('data-teachingclasstype');
    return value && value !== 'undefined' && value !== 'null';
  });

  return grabTaskModel.normalizeTarget({
    kind: grabTaskModel.TARGET_KIND.TEACHING_CLASS,
    name: courseName,
    electiveBatchId: currentElectiveBatchId(),
    teachingClassType: currentTeachingClassType(typedChoiceElement || explicitTypeElement || idElement),
    teachingClassId,
    queryScope: currentCourseQueryScope(element),
    courseId,
    courseNumber,
    teachingClassNo,
    teacher: firstMetadataText(element, [
      '.jxb-title', '.jsmc', '.skjs', '[data-field="JSXM"]', '[data-field="SKJS"]', '[class*="teacher"]'
    ]),
    time: firstMetadataText(element, ['.sjdd', '.sksj', '[data-field="SKSJ"]', '[class*="course-time"]']),
    campus: firstMetadataText(element, ['.xq', '.xqmc', '[data-field="XQMC"]', '[class*="campus"]'])
  });
}

function exactTargetIdentityMatches(left, right) {
  return left?.kind === grabTaskModel.TARGET_KIND.TEACHING_CLASS
    && right?.kind === grabTaskModel.TARGET_KIND.TEACHING_CLASS
    && String(left.electiveBatchId || '').trim()
    && String(right.electiveBatchId || '').trim()
    && String(left.electiveBatchId) === String(right.electiveBatchId)
    && String(left.teachingClassId || '').trim() === String(right.teachingClassId || '').trim();
}

function matchingConfiguredGrabTarget(pageTarget) {
  if (!pageTarget) return null;
  const exact = configuredGrabTargets.find(target => target.targetId === pageTarget.targetId);
  if (exact) return exact;
  const stableExact = configuredGrabTargets.find(target => exactTargetIdentityMatches(target, pageTarget));
  if (stableExact) return stableExact;
  return configuredGrabTargets.find(target => {
    return target.kind === grabTaskModel.TARGET_KIND.KEYWORD
      && grabTaskModel.targetMatchesCourse(target, {
        name: pageTarget.name,
        text: pageTarget.name,
        courseNumber: pageTarget.courseNumber
      })
      && grabTaskModel.targetAcceptsCandidate(target, pageTarget);
  }) || null;
}

function collectFavoriteCourseTargets() {
  const targets = [];
  const seenTargetIds = new Set();
  for (const row of document.querySelectorAll('.course-tr')) {
    if (!row.querySelector?.('.cv-delete-favorite')) continue;
    const target = targetFromCourseElement(row);
    if (!target || seenTargetIds.has(target.targetId)) continue;
    seenTargetIds.add(target.targetId);
    targets.push(target);
  }
  return targets;
}

async function importFavoriteCourseTargets() {
  if (!isGrabCoursePage()) {
    return { ok: false, code: 'NOT_COURSE_PAGE', message: '请先进入实际选课页面并打开“收藏”列表' };
  }
  const state = typeof getStateSnapshot === 'function' ? getStateSnapshot() : latestGrabPageState;
  if (state?.running || state?.authRecovery?.pending) {
    return { ok: false, code: 'TASK_RUNNING', message: '请先停止当前监控，再修改课程目标' };
  }

  const discoveredTargets = collectFavoriteCourseTargets();
  if (discoveredTargets.length === 0) {
    return {
      ok: false,
      code: 'NO_FAVORITES_VISIBLE',
      message: '当前页未发现收藏课程，请先打开“收藏”并等待课程列表加载完成'
    };
  }

  const stored = await chrome.storage.local.get([
    GRAB_TASK_CONFIG_KEY,
    'nju_grab_courses',
    'nju_grab_interval'
  ]);
  const current = grabTaskModel.normalizeTaskConfig(stored[GRAB_TASK_CONFIG_KEY], {
    legacyCourseText: stored.nju_grab_courses,
    intervalMs: stored.nju_grab_interval
  });
  const discoveredByTargetId = new Map(discoveredTargets.map(target => [target.targetId, target]));
  const discoveredForTarget = target => discoveredByTargetId.get(target.targetId)
    || discoveredTargets.find(discovered => exactTargetIdentityMatches(discovered, target))
    || null;
  let enrichedCount = 0;
  const enrichedGroups = current.groups.map(group => ({
    ...group,
    targets: group.targets.map(target => {
      const discovered = discoveredForTarget(target);
      if (!discovered) return target;
      const enriched = {
        ...target,
        teachingClassType: discovered.teachingClassType || target.teachingClassType,
        queryScope: discovered.queryScope || target.queryScope,
        courseId: discovered.courseId || target.courseId,
        courseNumber: discovered.courseNumber || target.courseNumber,
        teachingClassNo: discovered.teachingClassNo || target.teachingClassNo,
        teacher: discovered.teacher || target.teacher,
        time: discovered.time || target.time,
        campus: discovered.campus || target.campus
      };
      const changed = [
        'teachingClassType', 'queryScope', 'courseId', 'courseNumber',
        'teachingClassNo', 'teacher', 'time', 'campus'
      ].some(key => enriched[key] !== target[key]);
      if (!changed) return target;
      enrichedCount += 1;
      return enriched;
    })
  }));
  const wasExisting = discovered => current.targets.some(target => {
    return target.targetId === discovered.targetId || exactTargetIdentityMatches(target, discovered);
  });
  let next = enrichedCount > 0
    ? grabTaskModel.normalizeTaskConfig({ ...current, groups: enrichedGroups, updatedAt: Date.now() })
    : current;
  for (const target of discoveredTargets) next = grabTaskModel.addTargetToTaskConfig(next, target);

  const savedTargetIds = new Set(next.targets.map(target => target.targetId));
  const existingCount = discoveredTargets.filter(wasExisting).length;
  const addedCount = discoveredTargets.filter(target => {
    return !wasExisting(target) && savedTargetIds.has(target.targetId);
  }).length;
  const capacitySkippedCount = Math.max(0, discoveredTargets.length - existingCount - addedCount);
  if (addedCount > 0 || enrichedCount > 0) {
    await chrome.storage.local.set({ [GRAB_TASK_CONFIG_KEY]: next });
  }

  configuredGrabTargetIds = savedTargetIds;
  configuredGrabTargets = next.targets.slice();
  configuredGrabGroups = next.groups.slice();
  updateGrabPageStatus(latestGrabPageState || {});
  return {
    ok: true,
    discoveredCount: discoveredTargets.length,
    addedCount,
    enrichedCount,
    existingCount,
    capacitySkippedCount,
    totalTargetCount: next.targets.length
  };
}

function updateGrabTargetButton(button, target) {
  const configuredTarget = matchingConfiguredGrabTarget(target);
  const added = Boolean(configuredTarget);
  const exactConfiguredTarget = exactTargetIdentityMatches(configuredTarget, target);
  const running = Boolean(latestGrabPageState?.running);
  const targetState = configuredTarget
    ? latestGrabPageState?.targetStates?.[configuredTarget.targetId] || null
    : null;
  const runtimePresentation = exactConfiguredTarget && running
    ? grabPageTargetPresentation(targetState, true)
    : null;
  const presentation = exactConfiguredTarget
    ? {
      label: running
        ? `${runtimePresentation.label.replace('已满监控', '已满').replace('等待重试', '监控中')} · 移除`
        : '移除监控',
      detail: running
        ? `${runtimePresentation.detail}；请先停止监控后移除`
        : '点击移除此精确教学班监控目标',
      tone: running ? runtimePresentation.tone : 'remove'
    }
    : added
    ? grabPageTargetPresentation(targetState, running)
    : { label: '加入监控', detail: '将此教学班加入目标', tone: 'idle' };
  const disabled = added && !exactConfiguredTarget;
  const syncKey = [
    target.targetId,
    configuredTarget?.targetId || '',
    exactConfiguredTarget ? '1' : '0',
    presentation.label,
    presentation.detail,
    presentation.tone,
    disabled ? '1' : '0'
  ].join('\u001f');
  // 脏检查：按钮状态未变化且未处于加载态时跳过全部 DOM 写入，避免触发 MutationObserver 自我循环。
  if (button.dataset?.njuSyncKey === syncKey && !button.classList?.contains('is-loading')) {
    return;
  }
  button.dataset.njuSyncKey = syncKey;
  button.dataset.targetId = target.targetId;
  if (configuredTarget) button.dataset.configuredTargetId = configuredTarget.targetId;
  else delete button.dataset.configuredTargetId;
  const hasNativeDom = Boolean(button.ownerDocument?.createElement);
  if (hasNativeDom && exactConfiguredTarget) {
    let stateLabel = button.querySelector('[data-nju-grab-state-label]');
    let removeLabel = button.querySelector('[data-nju-grab-remove-label]');
    if (!stateLabel || !removeLabel) {
      stateLabel = button.ownerDocument.createElement('span');
      stateLabel.className = 'nju-grab-state-label';
      stateLabel.setAttribute('data-nju-grab-state-label', '');
      removeLabel = button.ownerDocument.createElement('span');
      removeLabel.className = 'nju-grab-remove-label';
      removeLabel.setAttribute('data-nju-grab-remove-label', '');
      button.replaceChildren(stateLabel, removeLabel);
    }
    const stateText = presentation.label.replace(/ · 移除$/, '');
    if (stateLabel.textContent !== stateText) stateLabel.textContent = stateText;
    if (removeLabel.textContent !== '移除监控') removeLabel.textContent = '移除监控';
  } else if (!hasNativeDom || !exactConfiguredTarget) {
    button.textContent = presentation.label;
  }
  button.classList.toggle('is-added', added);
  button.classList.toggle('is-exact-removable', exactConfiguredTarget);
  button.classList.toggle('is-active', added && presentation.tone === 'active');
  button.classList.toggle('is-selected', added && presentation.tone === 'success');
  button.classList.toggle('is-warning', added && presentation.tone === 'warning');
  button.classList.toggle('is-blocked', added && presentation.tone === 'danger');
  button.classList.toggle('is-muted', added && presentation.tone === 'muted');
  button.classList.toggle('is-remove', added && presentation.tone === 'remove');
  button.classList.remove('is-loading');
  // Keep the control clickable after adding: the same exact target can be removed.
  button.disabled = added && !exactConfiguredTarget;
  button.removeAttribute('aria-busy');
  button.title = added ? presentation.detail : '';
  button.setAttribute('aria-label', `${presentation.label}：${grabTaskModel.targetLabel(target)}${added ? `；${presentation.detail}` : ''}`);
}

async function addConfiguredGrabTarget(target, button) {
  if (!target || matchingConfiguredGrabTarget(target)) return;
  button.disabled = true;
  button.classList.add('is-loading');
  button.setAttribute('aria-busy', 'true');
  button.textContent = '添加中…';
  try {
    const storedTip = await chrome.storage.local.get([PUBLIC_FAVORITE_TIP_SEEN_KEY]);
    const queryScope = normalizeCourseScope(target.queryScope || target.teachingClassType);
    const recommendFavorite = PUBLIC_COURSE_SCOPES.has(queryScope)
      && queryScope !== 'SC'
      && !storedTip[PUBLIC_FAVORITE_TIP_SEEN_KEY];
    let next;
    if (globalThis.NjuGrabConfigStore?.mutateViaRuntime) {
      const result = await globalThis.NjuGrabConfigStore.mutateViaRuntime({
        op: 'addTarget',
        target,
        markPublicFavoriteTipSeen: recommendFavorite
      });
      if (!result?.ok) throw new Error(result?.message || '保存失败');
      next = result.config;
    } else {
      const stored = await chrome.storage.local.get([
        GRAB_TASK_CONFIG_KEY,
        'nju_grab_courses',
        'nju_grab_interval'
      ]);
      const current = grabTaskModel.normalizeTaskConfig(stored[GRAB_TASK_CONFIG_KEY], {
        legacyCourseText: stored.nju_grab_courses,
        intervalMs: stored.nju_grab_interval
      });
      next = grabTaskModel.addTargetToTaskConfig(current, target);
      await chrome.storage.local.set({
        [GRAB_TASK_CONFIG_KEY]: next,
        ...(recommendFavorite ? { [PUBLIC_FAVORITE_TIP_SEEN_KEY]: true } : {})
      });
    }
    configuredGrabTargetIds = new Set(next.targets.map(item => item.targetId));
    configuredGrabTargets = next.targets.slice();
    configuredGrabGroups = next.groups.slice();
    updateGrabTargetButton(button, target);
    updateGrabPageStatus(latestGrabPageState || {});
    if (typeof sendGrabRuntimeMessage === 'function') sendGrabRuntimeMessage({ action: 'grabTargetAdded', target });
    if (recommendFavorite) {
      showGrabPanelFeedback(
        '公共课建议先收藏，再从收藏页导入监控，查询更稳定；当前目标已正常加入',
        'info',
        10000
      );
    }
  } catch (error) {
    button.disabled = false;
    button.classList.remove('is-loading');
    button.removeAttribute('aria-busy');
    button.textContent = '重试添加';
    console.warn('[AutoGrab] 保存教学班目标失败', error);
  }
}

async function removeConfiguredGrabTarget(target, button) {
  if (!target) return { ok: false, code: 'INVALID_TARGET' };
  const configuredTarget = matchingConfiguredGrabTarget(target);
  if (!configuredTarget) {
    if (button) updateGrabTargetButton(button, target);
    return { ok: true, removed: false };
  }
  const state = typeof getStateSnapshot === 'function' ? getStateSnapshot() : latestGrabPageState;
  if (state?.running || state?.authRecovery?.pending) {
    const message = '请先停止当前监控，再移除课程目标';
    if (button) {
      button.title = message;
      button.setAttribute?.('aria-label', message);
    }
    requestGrabTargetRemoval(configuredTarget, button);
    return { ok: false, code: 'TASK_RUNNING', message };
  }
  if (button) {
    button.disabled = true;
    button.classList?.add('is-loading');
    button.textContent = '移除中…';
  }
  try {
    let next;
    if (globalThis.NjuGrabConfigStore?.mutateViaRuntime) {
      const result = await globalThis.NjuGrabConfigStore.mutateViaRuntime({
        op: 'removeTarget',
        targetId: configuredTarget.targetId
      });
      if (!result?.ok) throw new Error(result?.message || '移除失败');
      next = result.config;
    } else {
      const stored = await chrome.storage.local.get([
        GRAB_TASK_CONFIG_KEY,
        'nju_grab_courses',
        'nju_grab_interval'
      ]);
      const current = grabTaskModel.normalizeTaskConfig(stored[GRAB_TASK_CONFIG_KEY], {
        legacyCourseText: stored.nju_grab_courses,
        intervalMs: stored.nju_grab_interval
      });
      next = grabTaskModel.removeTargetFromTaskConfig(current, configuredTarget.targetId);
      await chrome.storage.local.set({ [GRAB_TASK_CONFIG_KEY]: next });
    }
    configuredGrabTargetIds = new Set(next.targets.map(item => item.targetId));
    configuredGrabTargets = next.targets.slice();
    configuredGrabGroups = next.groups.slice();
    if (button) updateGrabTargetButton(button, target);
    updateGrabPageStatus(latestGrabPageState || {});
    scheduleCourseTargetDecoration();
    if (typeof sendGrabRuntimeMessage === 'function') {
      sendGrabRuntimeMessage({ action: 'grabTargetRemoved', targetId: configuredTarget.targetId });
    }
    return { ok: true, removed: true };
  } catch (error) {
    if (button) {
      button.disabled = false;
      button.classList?.remove('is-loading');
      button.textContent = '重试移除';
    }
    console.warn('[AutoGrab] 移除教学班目标失败', error);
    return { ok: false, code: 'SAVE_FAILED', message: error?.message || '保存失败' };
  }
}

function grabTargetButtonContainer(row) {
  const anchor = row.querySelector('.cv-choice, .cv-delete-select, [data-tcid]');
  if (row.matches?.('.jxb-item')) {
    row.classList.add('nju-grab-enhanced');
    const actions = row.querySelector('.buttons') || anchor?.parentElement || row;
    actions.classList?.add('nju-grab-card-actions');
    return actions;
  }

  row.classList.add('nju-grab-enhanced-row');
  return row.querySelector('.cz') || anchor?.parentElement || row.lastElementChild || row;
}

function decorateCourseTargets() {
  if (!grabPageEnhancementsEnabled || !isGrabCoursePage()) return;
  const rows = document.querySelectorAll('.jxb-item, .course-tr');
  for (const row of rows) {
    const target = targetFromCourseElement(row);
    if (!target) continue;
    let button = row.querySelector(`.${GRAB_TARGET_BUTTON_CLASS}`);
    if (!button) {
      button = document.createElement('button');
      button.type = 'button';
      button.className = GRAB_TARGET_BUTTON_CLASS;
      button.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        const pageTarget = targetFromCourseElement(row);
        const configuredTarget = matchingConfiguredGrabTarget(pageTarget)
          || (button.dataset.configuredTargetId
            ? configuredGrabTargets.find(item => item.targetId === button.dataset.configuredTargetId)
            : null);
        if (configuredTarget) {
          requestGrabTargetRemoval(configuredTarget, button);
        } else if (pageTarget) {
          void addConfiguredGrabTarget(pageTarget, button);
        }
      });
      grabTargetButtonContainer(row).appendChild(button);
    }
    updateGrabTargetButton(button, target);
  }
}

function scheduleCourseTargetDecoration() {
  if (!grabPageEnhancementsEnabled || grabTargetDecorateTimer) return;
  grabTargetDecorateTimer = setTimeout(() => {
    grabTargetDecorateTimer = null;
    decorateCourseTargets();
  }, 80);
}

function handleCourseTargetMutations(records) {
  if (!grabPageEnhancementsEnabled) return;
  const hasPageMutation = Array.from(records || []).some(record => {
    const target = record?.target?.nodeType === 1 ? record.target : record?.target?.parentElement;
    if (!target) return false;
    if (target.closest?.(`.${GRAB_PAGE_STATUS_CLASS}, #${GRAB_RADAR_HOST_ID}, .${GRAB_TARGET_BUTTON_CLASS}`)) {
      return false;
    }
    const added = Array.from(record.addedNodes || []);
    const removed = Array.from(record.removedNodes || []);
    if (added.length > 0 && removed.length === 0
      && added.every(node => node?.nodeType === 1 && node.classList?.contains?.(GRAB_TARGET_BUTTON_CLASS))) {
      return false;
    }
    return true;
  });
  if (hasPageMutation) scheduleCourseTargetDecoration();
}

async function initializeCourseTargetControls() {
  if (!isGrabCoursePage() || !chrome.storage?.local) return;
  try {
    const stored = await chrome.storage.local.get([
      GRAB_TASK_CONFIG_KEY,
      GRAB_PAGE_ENHANCEMENTS_ENABLED_KEY,
      GRAB_SOUND_ENABLED_KEY,
      GRAB_UI_THEME_KEY,
      'nju_grab_courses',
      'nju_grab_interval'
    ]);
    const config = grabTaskModel.normalizeTaskConfig(stored[GRAB_TASK_CONFIG_KEY], {
      legacyCourseText: stored.nju_grab_courses,
      intervalMs: stored.nju_grab_interval
    });
    grabPageEnhancementsEnabled = stored[GRAB_PAGE_ENHANCEMENTS_ENABLED_KEY] !== false;
    grabSoundEnabled = stored[GRAB_SOUND_ENABLED_KEY] !== false;
    applyGrabRadarTheme(stored[GRAB_UI_THEME_KEY]);
    grabPanelHideSelected = readGrabPanelBooleanPreference(GRAB_PANEL_HIDE_SELECTED_KEY);
    configuredGrabTargetIds = new Set(config.targets.map(target => target.targetId));
    configuredGrabTargets = config.targets.slice();
    configuredGrabGroups = config.groups.slice();
    configuredGrabInterval = config.intervalMs;
  } catch {
    configuredGrabTargetIds = new Set();
    configuredGrabTargets = [];
    configuredGrabGroups = [];
    configuredGrabInterval = 5000;
  }
  updateGrabPageStatus(typeof getStateSnapshot === 'function' ? getStateSnapshot() : {});
  decorateCourseTargets();
  grabTargetObserver = new MutationObserver(handleCourseTargetMutations);
  grabTargetObserver.observe(document.body || document.documentElement, { childList: true, subtree: true });
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    if (changes[GRAB_PAGE_ENHANCEMENTS_ENABLED_KEY]) {
      void setGrabPageEnhancementsEnabled(
        changes[GRAB_PAGE_ENHANCEMENTS_ENABLED_KEY].newValue !== false,
        { persist: false }
      );
    }
    if (changes[GRAB_SOUND_ENABLED_KEY]) {
      grabSoundEnabled = changes[GRAB_SOUND_ENABLED_KEY].newValue !== false;
    }
    if (changes[GRAB_UI_THEME_KEY]) {
      applyGrabRadarTheme(changes[GRAB_UI_THEME_KEY].newValue);
    }
    if (changes[GRAB_TASK_CONFIG_KEY]) {
      const config = grabTaskModel.normalizeTaskConfig(changes[GRAB_TASK_CONFIG_KEY].newValue);
      configuredGrabTargetIds = new Set(config.targets.map(target => target.targetId));
      configuredGrabTargets = config.targets.slice();
      configuredGrabGroups = config.groups.slice();
      configuredGrabInterval = config.intervalMs;
      updateGrabPageStatus(latestGrabPageState || {});
      scheduleCourseTargetDecoration();
    }
  });
}


// DOM UI Interactions
function findCourseTabElement(scope) {
  if (grabScopeNavigator?.findCourseTabElement) return grabScopeNavigator.findCourseTabElement(scope, document);
  const normalizedScope = normalizeCourseScope(scope);
  if (!normalizedScope) return null;
  const displayScope = courseScopeLabel(normalizedScope);
  const isVisible = el => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  const tabs = [...document.querySelectorAll('a, button, li, [role="tab"], [data-teachingclasstype], .cv-tab, .nav-item, .el-tabs__item, .ant-tabs-tab, .item')]
      .filter(el => !el.closest('table, tbody, tr, .course-jxb-container, .course-list, .cv-tbody, .nju-grab-status-panel'));
  const exactScopeTabs = tabs.filter(tab => {
    return isVisible(tab)
      && normalizeCourseScope(tab.getAttribute?.('data-teachingclasstype')) === normalizedScope;
  });
  if (exactScopeTabs.length > 0) return exactScopeTabs[exactScopeTabs.length - 1];
  const targetTabs = tabs.filter(tab => {
      if (!isVisible(tab)) return false;
      const text = (tab.textContent || '').trim();
      return text && (
          text === displayScope || 
          text === `我的${displayScope}` || 
          (text.includes(displayScope) && text.length < displayScope.length + 6)
      );
  });
  return targetTabs.length > 0 ? targetTabs[targetTabs.length - 1] : null;
}

function activateCourseTabElement(element, isActive = () => true) {
  if (grabScopeNavigator?.activateCourseTabElement) {
    return grabScopeNavigator.activateCourseTabElement(element, isActive, window);
  }
  if (!element) return false;
  if (typeof element.dispatchEvent === 'function' && typeof MouseEvent === 'function') {
    const PointerEventCtor = typeof PointerEvent === 'function' ? PointerEvent : null;
    for (const [eventName, Ctor] of [
      ['pointerdown', PointerEventCtor],
      ['mousedown', MouseEvent],
      ['pointerup', PointerEventCtor],
      ['mouseup', MouseEvent],
      ['click', MouseEvent]
    ]) {
      if (!isActive()) return false;
      if (!Ctor) continue;
      element.dispatchEvent(new Ctor(eventName, { bubbles: true, cancelable: true, view: window }));
    }
    return true;
  }
  if (!isActive()) return false;
  if (typeof element.click === 'function') {
    element.click();
    return true;
  }
  return false;
}

async function waitForCourseTab(scope, attempts = 8, isActive = () => true) {
  if (grabScopeNavigator?.waitForCourseTab) {
    return grabScopeNavigator.waitForCourseTab(scope, attempts, isActive, { sleep, document });
  }
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (!isActive()) return null;
    const tab = findCourseTabElement(scope);
    if (tab) return tab;
    await sleep(250);
    if (!isActive()) return null;
  }
  return null;
}

async function jumpToCourseTab(scope, notifyIfMissing = true, token = null) {
  const isActive = () => token
    ? isAutomaticCourseScopeNavigationActive(token)
    : true;
  const onNotFound = notifyIfMissing
    ? message => showGrabPanelFeedback(message, 'warning', 5000)
    : null;
  if (grabScopeNavigator?.jumpToCourseTab) {
    return grabScopeNavigator.jumpToCourseTab(scope, { isActive, sleep, document, onNotFound });
  }
  const normalizedScope = normalizeCourseScope(scope);
  if (!isActive()) return false;
  const directTab = findCourseTabElement(normalizedScope);
  if (directTab) return activateCourseTabElement(directTab, isActive);

  const path = courseScopeNavigationPath(normalizedScope);
  for (const step of path) {
    if (!isActive()) return false;
    const targetTab = await waitForCourseTab(step, step === normalizedScope ? 8 : 2, isActive);
    if (!targetTab || !activateCourseTabElement(targetTab, isActive)) {
      if (!isActive()) return false;
      if (onNotFound) {
        onNotFound(`未在屏幕上找到可见的“${courseScopeLabel(normalizedScope)}”切换按钮，请手动点击对应的选课标签页。`);
      }
      return false;
    }
    if (step !== normalizedScope) {
      await sleep(300);
      if (!isActive()) return false;
    }
  }
  return true;
}

function scheduleAutomaticCourseScopeNavigation(scopes) {
  if (automaticCourseScopeNavigationTimer !== null) return;
  if (automaticCourseScopeNavigationInFlight) {
    if (isAutomaticCourseScopeNavigationActive(automaticCourseScopeNavigationInFlightToken)) return;
    invalidateAutomaticCourseScopeNavigation();
  }
  const currentTime = Date.now();
  const candidates = [...new Set([...scopes].map(normalizeCourseScope).filter(Boolean))]
    .sort((left, right) => {
      return (automaticCourseScopeLastAttempt.get(left) || 0)
        - (automaticCourseScopeLastAttempt.get(right) || 0);
    });
  const scope = candidates.find(candidate => {
    const lastRunId = automaticCourseScopeLastAttemptRunId.get(candidate);
    const currentRunId = Math.max(0, Number(latestGrabPageState?.runId) || 0);
    return currentTime - (automaticCourseScopeLastAttempt.get(candidate) || 0) >= 4000
      || (currentRunId > 0 && lastRunId !== undefined && lastRunId !== currentRunId);
  });
  if (!scope) return;

  const token = automaticCourseScopeNavigationToken();
  const scheduledTimer = { timeoutId: null };
  automaticCourseScopeNavigationTimer = scheduledTimer;
  scheduledTimer.timeoutId = setTimeout(() => {
    if (automaticCourseScopeNavigationTimer !== scheduledTimer) return;
    automaticCourseScopeNavigationTimer = null;
    if (!isAutomaticCourseScopeNavigationActive(token)) return;
    automaticCourseScopeNavigationInFlight = true;
    automaticCourseScopeNavigationInFlightToken = token;
    automaticCourseScopeLastAttempt.set(scope, Date.now());
    automaticCourseScopeLastAttemptRunId.set(scope, token.runId);
    void jumpToCourseTab(scope, false, token).finally(() => {
      if (token.generation === automaticCourseScopeNavigationGeneration) {
        automaticCourseScopeNavigationInFlight = false;
        automaticCourseScopeNavigationInFlightToken = null;
      }
    });
  }, 200);
}

function highlightNativeCourseTab(scope) {
  if (grabScopeNavigator?.highlightNativeCourseTab) {
    grabScopeNavigator.highlightNativeCourseTab(scope, document);
    return;
  }
  const targetTab = findCourseTabElement(scope);
  if (targetTab && !targetTab.classList.contains('nju-grab-native-glow')) {
    targetTab.classList.add('nju-grab-native-glow');
  }
}


globalThis.NjuGrabRadarUI = Object.freeze({
  ensureGrabPageStatusPanel,
  renderGrabPageStatus,
  updateGrabPageStatus,
  updateGrabPageCountdown,
  clampGrabPanelToBounds,
  showGrabPanelFeedback,
  hideGrabPageStatusPanel,
  removeGrabPageStatusPanel,
  removeGrabPageEnhancements,
  setGrabPageEnhancementsEnabled,
  decorateCourseTargets,
  collectFavoriteCourseTargets,
  importFavoriteCourseTargets,
  initializeCourseTargetControls,
  jumpToCourseTab,
  findCourseTabElement,
  activateCourseTabElement,
  highlightNativeCourseTab,
  clearNativeCourseTabHighlights
});
