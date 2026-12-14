// Optional, once-per-browser-session SSO preparation, multi-tab auth lease
// coordination, logout cooldown, sanitized auth history, and action badge sync.
if (typeof importScripts === 'function') {
    importScripts('auth-common.js');
    importScripts('auth-slider-captcha.js', 'auth-background-login.js', 'grab-task-model.js', 'grab-task-session.js');
    importScripts('grab-config-store.js');
}

(function initNjuAuthSessionPrewarmer(global) {
    'use strict';

    const authCommon = global.NjuAuthCommon;
    const AUTH_LOGIN_URL = 'https://authserver.nju.edu.cn/authserver/login';
    const AUTH_LOGIN_PATH = '/authserver/login';
    const PREWARM_ENABLED_KEY = 'nju_auth_prewarm_enabled';
    const STATE_KEY = 'nju_auth_prewarm_state';
    const SESSION_PASS_KEY = 'nju_session_pass';
    const PASS_SESSION_ONLY_KEY = 'nju_pass_session_only';
    const LOGOUT_PAUSE_KEY = authCommon?.LOGOUT_PAUSE_STORAGE_KEY || 'nju_auth_logout_pause_v1';
    const LOGOUT_PAUSE_WINDOW_MS = authCommon?.LOGOUT_PAUSE_WINDOW_MS || 30000;
    const AUTH_HISTORY_KEY = authCommon?.AUTH_HISTORY_KEY || 'nju_auth_history_v1';
    const MAX_AUTH_HISTORY = authCommon?.MAX_AUTH_HISTORY || 6;
    const ALARM_NAME = 'nju-auth-prewarm-timeout';
    const TRUSTED_CREDENTIAL_ORIGINS = new Set([
        'https://authserver.nju.edu.cn',
        'https://xk.nju.edu.cn'
    ]);
    const SETTINGS_KEYS = [
        PREWARM_ENABLED_KEY,
        'nju_enabled',
        'nju_user',
        'nju_pass',
        PASS_SESSION_ONLY_KEY,
        'nju_auto_click'
    ];

    function defaultState() {
        return {
            phase: 'idle',
            attempted: false,
            suppressed: false,
            tabId: null,
            runId: 0,
            startedAt: 0,
            updatedAt: 0,
            durationMs: 0,
            errorCode: '',
            needsCredentialUpdate: false,
            reason: ''
        };
    }

    function normalizeState(value) {
        return {
            ...defaultState(),
            ...(value && typeof value === 'object' ? value : {}),
            tabId: null
        };
    }

    function isEligible(settings, { allowManualWithoutPrewarm = false } = {}) {
        const prewarmOk = allowManualWithoutPrewarm || settings?.[PREWARM_ENABLED_KEY] === true;
        return prewarmOk
            && settings?.nju_enabled !== false
            && settings?.nju_auto_click !== false
            && Boolean(String(settings?.nju_user || '').trim())
            && Boolean(settings?.nju_pass);
    }

    // 多标签页并发统一认证防踩踏锁：恢复多个南大标签页时只允许一个主标签页执行提交；
    // 严格按 tabId 隔离：绝不对刚完成认证的同一标签页返回 peerCompleted，且每个等待标签页最多只放行一次，
    // 从根源杜绝同标签页“退出登录 -> 无限刷新”死循环。
    function createAuthTabCoordinator(options = {}) {
        const now = typeof options.now === 'function' ? options.now : () => Date.now();
        const leaseTtlMs = Math.max(2000, Number(options.leaseTtlMs) || 8000);
        const completionReuseMs = Math.max(1000, Number(options.completionReuseMs) || 6000);
        let sequence = 0;
        let activeLease = null;
        let lastCompletion = null;

        function acquire(tabId) {
            const current = now();
            if (lastCompletion
                && current - lastCompletion.at <= completionReuseMs
                && tabId !== null && tabId !== undefined
                && lastCompletion.tabId !== null && lastCompletion.tabId !== undefined
                && tabId !== lastCompletion.tabId
                && !lastCompletion.reloadedTabIds.has(tabId)) {
                lastCompletion.reloadedTabIds.add(tabId);
                return { ok: true, acquired: false, peerCompleted: true };
            }
            if (activeLease && activeLease.expiresAt > current && activeLease.tabId !== tabId) {
                return { ok: true, acquired: false, peerCompleted: false, holderTabId: activeLease.tabId };
            }
            sequence += 1;
            activeLease = {
                leaseId: `auth-lease-${sequence}-${current}`,
                tabId: tabId ?? null,
                expiresAt: current + leaseTtlMs
            };
            return { ok: true, acquired: true, peerCompleted: false, leaseId: activeLease.leaseId };
        }

        function release(leaseId, completed = false, tabId = null) {
            const ownerTabId = tabId ?? activeLease?.tabId ?? null;
            if (activeLease && (!leaseId || activeLease.leaseId === leaseId)) {
                activeLease = null;
            }
            if (completed && ownerTabId !== null && ownerTabId !== undefined) {
                lastCompletion = {
                    tabId: ownerTabId,
                    at: now(),
                    reloadedTabIds: new Set()
                };
            }
            return { ok: true };
        }

        function markAuthenticated(tabId) {
            if (activeLease && (tabId === null || tabId === undefined || activeLease.tabId === tabId)) {
                activeLease = null;
            }
            if (tabId !== null && tabId !== undefined) {
                lastCompletion = {
                    tabId,
                    at: now(),
                    reloadedTabIds: new Set()
                };
            }
            return { ok: true };
        }

        function reset() {
            activeLease = null;
            lastCompletion = null;
        }

        return Object.freeze({ acquire, release, markAuthenticated, reset });
    }

    function createAuthSessionPrewarmer(deps) {
        // 使用两段式串行队列保护所有状态转换，彻底消除并发 start/reconcile 双发认证的竞态，
        // 同时不阻塞网络认证期间的 cancel / handlePageEvent 立即中止。
        let transitionQueue = Promise.resolve();

        function enqueue(operation) {
            const next = transitionQueue.then(operation, operation);
            transitionQueue = next.catch(() => {});
            return next;
        }

        async function readState() {
            return normalizeState(await deps.readState());
        }

        async function writeState(next) {
            const state = normalizeState(next);
            await deps.writeState(state);
            if (typeof deps.publishState === 'function') await deps.publishState(state);
            return state;
        }

        async function clearTimeoutAlarm() {
            if (typeof deps.clearTimeoutAlarm === 'function') await deps.clearTimeoutAlarm();
        }

        async function finish(state, phase, reason, options = {}) {
            const next = await writeState({
                ...state,
                phase,
                reason,
                updatedAt: deps.now(),
                durationMs: Number.isFinite(Number(options.durationMs)) ? Math.max(0, Math.round(Number(options.durationMs))) : (state.durationMs || 0),
                errorCode: options.errorCode ?? '',
                needsCredentialUpdate: Boolean(options.needsCredentialUpdate),
                attempted: options.attempted ?? state.attempted,
                suppressed: options.suppressed ?? state.suppressed
            });
            await clearTimeoutAlarm();
            return next;
        }

        async function start(reason = 'startup', options = {}) {
            const forceManual = Boolean(options.forceManual);
            const claim = await enqueue(async () => {
                const state = await readState();
                const settings = await deps.getSettings();
                const eligible = isEligible(settings, { allowManualWithoutPrewarm: forceManual });
                if (!eligible) {
                    const missingCreds = !String(settings?.nju_user || '').trim() || !settings?.nju_pass;
                    const next = await writeState({
                        ...state,
                        phase: forceManual
                            ? 'attention'
                            : (settings?.[PREWARM_ENABLED_KEY] === true ? 'idle' : 'disabled'),
                        attempted: false,
                        suppressed: false,
                        updatedAt: deps.now(),
                        reason: missingCreds
                            ? '请先保存完整学号和密码'
                            : (settings?.[PREWARM_ENABLED_KEY] === true || forceManual
                                ? '等待统一认证自动提交或账号配置'
                                : '功能未开启')
                    });
                    return { proceed: false, state: next };
                }
                if (!forceManual && (state.suppressed || state.attempted || state.phase === 'running')) {
                    return { proceed: false, state };
                }
                if (forceManual && state.phase === 'running') {
                    return { proceed: false, state };
                }

                const runId = state.runId + 1;
                const runningState = await writeState({
                    ...state,
                    phase: 'running',
                    attempted: true,
                    suppressed: false,
                    runId,
                    startedAt: deps.now(),
                    updatedAt: deps.now(),
                    errorCode: '',
                    needsCredentialUpdate: false,
                    reason: forceManual
                        ? '正在验证统一认证会话'
                        : (reason === 'startup' ? '正在准备无感登录' : '正在后台准备无感登录')
                });
                if (typeof deps.scheduleTimeoutAlarm === 'function') await deps.scheduleTimeoutAlarm();
                return { proceed: true, runId, settings, state: runningState };
            });

            if (!claim.proceed) return claim.state;

            let result;
            const startedAt = deps.now();
            try {
                result = await deps.authenticate(claim.settings);
            } catch (error) {
                result = {
                    ok: false,
                    attention: error?.name !== 'AbortError',
                    code: error?.name === 'AbortError' ? 'ABORTED' : 'NETWORK_ERROR',
                    error: error?.name === 'AbortError' ? '后台认证已取消' : '后台认证请求失败，本次不会重试',
                    durationMs: Math.max(0, deps.now() - startedAt)
                };
            }

            return enqueue(async () => {
                const current = await readState();
                if (current.runId !== claim.runId || current.phase !== 'running') return current;
                const durationMs = Number.isFinite(Number(result?.durationMs))
                    ? Math.max(0, Math.round(Number(result.durationMs)))
                    : Math.max(0, deps.now() - startedAt);

                if (result?.ok) {
                    const readyReason = result.alreadyAuthenticated
                        ? '统一认证会话已经可用'
                        : '统一认证会话已准备';
                    if (typeof deps.recordAuthEvent === 'function') {
                        await deps.recordAuthEvent({
                            at: deps.now(),
                            source: 'prewarm',
                            serviceLabel: '统一身份认证',
                            serviceHost: 'authserver.nju.edu.cn',
                            status: 'success',
                            durationMs,
                            needsCaptcha: typeof result.needsCaptcha === 'boolean' ? result.needsCaptcha : false,
                            reason: readyReason
                        });
                    }
                    return finish(current, 'ready', readyReason, { durationMs });
                }

                const failReason = result?.error || '后台认证未完成，本次不会重试';
                if (typeof deps.recordAuthEvent === 'function') {
                    await deps.recordAuthEvent({
                        at: deps.now(),
                        source: 'prewarm',
                        serviceLabel: '统一身份认证',
                        serviceHost: 'authserver.nju.edu.cn',
                        status: result?.code === 'ABORTED' ? 'cancelled' : 'failed',
                        durationMs,
                        reason: failReason
                    });
                }
                return finish(
                    current,
                    result?.attention ? 'attention' : 'failed',
                    failReason,
                    {
                        durationMs,
                        errorCode: result?.code || '',
                        needsCredentialUpdate: Boolean(result?.needsCredentialUpdate)
                    }
                );
            });
        }

        async function retry(reason = 'manual') {
            return start(reason, { forceManual: true });
        }

        async function cancel(reason = 'cancelled', options = {}) {
            return enqueue(async () => {
                const state = await readState();
                if (state.phase === 'running' && typeof deps.abortAuthentication === 'function') {
                    deps.abortAuthentication();
                }
                return finish(state, options.phase || 'cancelled', reason, {
                    attempted: options.attempted ?? state.attempted,
                    suppressed: options.suppressed ?? state.suppressed
                });
            });
        }

        async function resumeWhenWindowAvailable() {
            return start('resume');
        }

        async function handlePageEvent(event) {
            if (!event) return enqueue(readState);
            if (event.kind === 'logout') {
                return cancel('检测到用户退出统一认证', { attempted: true, suppressed: true });
            }
            return enqueue(async () => {
                const state = await readState();
                if (state.phase === 'running' && event.kind === 'page' && event.path === AUTH_LOGIN_PATH) {
                    if (typeof deps.abortAuthentication === 'function') deps.abortAuthentication();
                    return finish(state, 'cancelled', '用户已打开认证页，交由可见页面处理', {
                        attempted: state.attempted,
                        suppressed: state.suppressed
                    });
                }
                return state;
            });
        }

        async function handleTabRemoved() {
            return enqueue(readState);
        }

        async function handleTimeoutAlarm() {
            return enqueue(async () => {
                const state = await readState();
                if (state.phase === 'running') {
                    if (typeof deps.abortAuthentication === 'function') deps.abortAuthentication();
                    return finish(state, 'failed', '后台认证超时', {
                        attempted: state.attempted,
                        suppressed: state.suppressed,
                        errorCode: 'TIMEOUT'
                    });
                }
                return state;
            });
        }

        async function reconcileSettings() {
            const decision = await enqueue(async () => {
                const state = await readState();
                const settings = await deps.getSettings();
                if (!settings?.[PREWARM_ENABLED_KEY]) {
                    if (state.phase === 'running') deps.abortAuthentication?.();
                    return {
                        shouldStart: false,
                        state: await finish(state, 'disabled', '功能未开启', {
                            attempted: false,
                            suppressed: false
                        })
                    };
                }
                if (!isEligible(settings)) {
                    if (state.phase === 'running') deps.abortAuthentication?.();
                    return {
                        shouldStart: false,
                        state: await finish(state, 'idle', '等待统一认证自动提交或账号配置', {
                            attempted: false,
                            suppressed: false
                        })
                    };
                }
                return { shouldStart: !state.attempted && !state.suppressed && state.phase !== 'running', state };
            });
            if (decision.shouldStart) return start('settings-changed');
            return decision.state;
        }

        return Object.freeze({
            start,
            retry,
            resumeWhenWindowAvailable,
            cancel,
            handlePageEvent,
            handleTabRemoved,
            handleTimeoutAlarm,
            reconcileSettings,
            getState: () => enqueue(readState)
        });
    }

    function computeActionBadge({ grabState, prewarmState } = {}) {
        const phase = String(grabState?.phase || '');
        const authStage = String(grabState?.authRecovery?.stage || '');
        if (phase === 'PAUSED_STRUCTURE' || authStage === 'MANUAL_REQUIRED') {
            return { text: '!', color: '#b42318' };
        }
        if (phase === 'PAUSED_AUTH' || grabState?.authRecovery?.pending) {
            return { text: '登', color: '#b54708' };
        }
        if (grabState?.running) {
            const remaining = Math.max(0, Number(grabState?.remainingTargets?.length) || Number(grabState?.remainingCount) || 0);
            return { text: remaining > 0 ? String(Math.min(99, remaining)) : 'ON', color: '#14804a' };
        }
        const selectedCount = Math.max(0, Number(grabState?.successTargets?.length) || Number(grabState?.selectedCount) || 0);
        if (phase === 'COMPLETED' && selectedCount > 0) {
            return { text: `${Math.min(9, selectedCount)}✓`, color: '#14804a' };
        }
        if (prewarmState?.phase === 'attention') {
            return { text: '!', color: '#b54708' };
        }
        return { text: '', color: '#634798' };
    }

    global.NjuAuthSessionPrewarmer = Object.freeze({
        AUTH_LOGIN_URL,
        AUTH_LOGIN_PATH,
        PREWARM_ENABLED_KEY,
        STATE_KEY,
        SESSION_PASS_KEY,
        PASS_SESSION_ONLY_KEY,
        ALARM_NAME,
        SETTINGS_KEYS,
        createAuthSessionPrewarmer,
        createAuthTabCoordinator,
        computeActionBadge
    });

    if (!global.chrome?.runtime || !global.chrome?.storage?.local || !global.chrome?.storage?.session) return;

    const chromeApi = global.chrome;
    const backgroundLogin = global.NjuAuthBackgroundLogin?.createAuthBackgroundLogin({
        fetchImpl: global.fetch.bind(global),
        sliderRuntime: global.NjuAuthSliderCaptcha
    });
    const tabCoordinator = createAuthTabCoordinator({ now: () => Date.now() });
    let activeAbortController = null;
    let latestGrabBadgeState = null;
    let latestPrewarmBadgeState = null;

    function syncExtensionActionBadge() {
        if (!chromeApi.action?.setBadgeText) return;
        const badge = computeActionBadge({
            grabState: latestGrabBadgeState,
            prewarmState: latestPrewarmBadgeState
        });
        try {
            chromeApi.action.setBadgeText({ text: badge.text }).catch?.(() => {});
            if (badge.text && chromeApi.action.setBadgeBackgroundColor) {
                chromeApi.action.setBadgeBackgroundColor({ color: badge.color }).catch?.(() => {});
            }
        } catch {
            // Badge update is best-effort.
        }
    }

    async function appendAuthHistory(rawEvent) {
        const event = authCommon?.normalizeAuthEvent ? authCommon.normalizeAuthEvent(rawEvent) : rawEvent;
        try {
            const stored = await chromeApi.storage.session.get(AUTH_HISTORY_KEY);
            const list = Array.isArray(stored?.[AUTH_HISTORY_KEY]) ? stored[AUTH_HISTORY_KEY] : [];
            const next = [event, ...list].slice(0, MAX_AUTH_HISTORY);
            await chromeApi.storage.session.set({ [AUTH_HISTORY_KEY]: next });
            try {
                await chromeApi.runtime.sendMessage({ action: 'authHistoryUpdated', history: next });
            } catch {
                // Popup is normally closed.
            }
            return next;
        } catch {
            return [];
        }
    }

    function isTrustedCredentialSender(sender) {
        if (!sender) return false;
        // 扩展自身 Popup/页面无 tab 属性且 id 匹配自身扩展。
        if (!sender.tab && sender.id === chromeApi.runtime.id) return true;
        try {
            return TRUSTED_CREDENTIAL_ORIGINS.has(new URL(sender.url).origin);
        } catch {
            return false;
        }
    }

    const controller = createAuthSessionPrewarmer({
        getSettings: async () => {
            const local = await chromeApi.storage.local.get(SETTINGS_KEYS);
            if (!local.nju_pass && local[PASS_SESSION_ONLY_KEY] === true) {
                const sessionData = await chromeApi.storage.session.get(SESSION_PASS_KEY);
                return { ...local, nju_pass: String(sessionData?.[SESSION_PASS_KEY] || '') };
            }
            return local;
        },
        readState: async () => (await chromeApi.storage.session.get(STATE_KEY))[STATE_KEY],
        writeState: state => chromeApi.storage.session.set({ [STATE_KEY]: state }),
        authenticate: async settings => {
            if (!backgroundLogin) throw new Error('后台认证运行时未加载');
            const abortController = new AbortController();
            activeAbortController = abortController;
            try {
                return await backgroundLogin.login({
                    username: settings.nju_user,
                    password: settings.nju_pass,
                    signal: abortController.signal
                });
            } finally {
                if (activeAbortController === abortController) activeAbortController = null;
            }
        },
        abortAuthentication: () => activeAbortController?.abort(),
        scheduleTimeoutAlarm: () => chromeApi.alarms.create(ALARM_NAME, { when: Date.now() + 30000 }),
        clearTimeoutAlarm: () => chromeApi.alarms.clear(ALARM_NAME),
        now: () => Date.now(),
        recordAuthEvent: appendAuthHistory,
        publishState: async state => {
            latestPrewarmBadgeState = state;
            syncExtensionActionBadge();
            try {
                await chromeApi.runtime.sendMessage({ action: 'authPrewarmStatusChanged', state });
            } catch {
                // Popup is normally closed; no listener is expected.
            }
        }
    });

    chromeApi.runtime.onStartup.addListener(() => {
        controller.start('startup').catch(() => {});
    });

    chromeApi.alarms.onAlarm.addListener(alarm => {
        if (alarm.name === ALARM_NAME) controller.handleTimeoutAlarm().catch(() => {});
    });

    chromeApi.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && SETTINGS_KEYS.some(key => changes[key])) {
            controller.reconcileSettings().catch(() => {});
        } else if (area === 'session' && changes[SESSION_PASS_KEY]) {
            controller.reconcileSettings().catch(() => {});
        }
    });

    chromeApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (message?.action === 'getAuthPrewarmStatus') {
            controller.getState()
                .then(state => sendResponse({ ok: true, state }))
                .catch(error => sendResponse({ ok: false, error: error?.message || '无法读取预认证状态' }));
            return true;
        }
        if (message?.action === 'retryAuthPrewarm') {
            if (sender?.tab || sender?.id !== chromeApi.runtime.id) {
                sendResponse({ ok: false, error: '仅扩展界面可触发会话测试' });
                return undefined;
            }
            chromeApi.storage.session.remove(LOGOUT_PAUSE_KEY).catch(() => {});
            tabCoordinator.reset();
            controller.retry('manual')
                .then(state => sendResponse({ ok: true, state }))
                .catch(error => sendResponse({ ok: false, error: error?.message || '验证统一认证会话失败' }));
            return true;
        }
        if (message?.action === 'getAuthHistory') {
            chromeApi.storage.session.get(AUTH_HISTORY_KEY)
                .then(data => sendResponse({ ok: true, history: Array.isArray(data?.[AUTH_HISTORY_KEY]) ? data[AUTH_HISTORY_KEY] : [] }))
                .catch(() => sendResponse({ ok: true, history: [] }));
            return true;
        }
        if (message?.action === 'recordAuthAttempt') {
            if (!isTrustedCredentialSender(sender)) {
                sendResponse({ ok: false, error: '未授权来源' });
                return undefined;
            }
            appendAuthHistory(message.event)
                .then(history => sendResponse({ ok: true, history }))
                .catch(() => sendResponse({ ok: false }));
            return true;
        }
        if (message?.action === 'authLogoutDetected') {
            const until = Date.now() + LOGOUT_PAUSE_WINDOW_MS;
            tabCoordinator.reset();
            chromeApi.storage.session.set({ [LOGOUT_PAUSE_KEY]: { until, at: Date.now() } })
                .then(() => sendResponse({ ok: true, until }))
                .catch(() => sendResponse({ ok: false }));
            return true;
        }
        if (message?.action === 'getAuthLogoutPause') {
            chromeApi.storage.session.get(LOGOUT_PAUSE_KEY)
                .then(data => {
                    const until = Number(data?.[LOGOUT_PAUSE_KEY]?.until) || 0;
                    const remainingMs = Math.max(0, until - Date.now());
                    sendResponse({ ok: true, paused: remainingMs > 0, remainingMs });
                })
                .catch(() => sendResponse({ ok: true, paused: false, remainingMs: 0 }));
            return true;
        }
        if (message?.action === 'clearAuthLogoutPause') {
            chromeApi.storage.session.remove(LOGOUT_PAUSE_KEY)
                .then(() => sendResponse({ ok: true }))
                .catch(() => sendResponse({ ok: false }));
            return true;
        }
        if (message?.action === 'acquireAuthTabLease') {
            if (!isTrustedCredentialSender(sender)) {
                sendResponse({ ok: false, error: '未授权来源' });
                return undefined;
            }
            sendResponse(tabCoordinator.acquire(sender?.tab?.id ?? null));
            return undefined;
        }
        if (message?.action === 'releaseAuthTabLease') {
            sendResponse(tabCoordinator.release(message.leaseId, false, sender?.tab?.id ?? null));
            return undefined;
        }
        if (message?.action === 'completeAuthTabLease') {
            sendResponse(tabCoordinator.release(message.leaseId, true, sender?.tab?.id ?? null));
            return undefined;
        }
        if (message?.action === 'authLoginSucceeded') {
            if (isTrustedCredentialSender(sender)) {
                tabCoordinator.markAuthenticated(sender?.tab?.id ?? null);
                chromeApi.storage.session.remove(LOGOUT_PAUSE_KEY).catch(() => {});
            }
            sendResponse({ ok: true });
            return undefined;
        }
        if (message?.action === 'syncActionBadge') {
            latestGrabBadgeState = message.grabState || null;
            syncExtensionActionBadge();
            sendResponse({ ok: true });
            return undefined;
        }
        if (message?.action === 'getSessionCredentials') {
            if (!isTrustedCredentialSender(sender)) {
                sendResponse({ ok: false, error: '未授权的凭证读取来源' });
                return undefined;
            }
            chromeApi.storage.session.get(SESSION_PASS_KEY)
                .then(data => sendResponse({ ok: true, password: String(data?.[SESSION_PASS_KEY] || '') }))
                .catch(error => sendResponse({ ok: false, error: error?.message || '无法读取会话密码' }));
            return true;
        }
        if (message?.action === 'setSessionCredentials') {
            if (sender?.tab || sender?.id !== chromeApi.runtime.id) {
                sendResponse({ ok: false, error: '仅扩展界面可更新会话密码' });
                return undefined;
            }
            const nextPassword = String(message.password || '');
            const op = nextPassword
                ? chromeApi.storage.session.set({ [SESSION_PASS_KEY]: nextPassword })
                : chromeApi.storage.session.remove(SESSION_PASS_KEY);
            op.then(() => sendResponse({ ok: true }))
                .catch(error => sendResponse({ ok: false, error: error?.message || '无法更新会话密码' }));
            return true;
        }
        if (message?.action === 'authPrewarmPageEvent') {
            controller.handlePageEvent(message, sender?.tab?.id).catch(() => {});
        } else if (message?.action === 'authPrewarmLogout') {
            controller.handlePageEvent({ kind: 'logout' }, sender?.tab?.id).catch(() => {});
        }
        return undefined;
    });
})(typeof globalThis !== 'undefined' ? globalThis : window);
