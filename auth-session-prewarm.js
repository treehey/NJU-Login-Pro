// Optional, once-per-browser-session SSO preparation. Authentication runs
// entirely in the extension service worker, so no browser tab is created.
if (typeof importScripts === 'function') {
    importScripts('auth-slider-captcha.js', 'auth-background-login.js', 'grab-task-model.js', 'grab-task-session.js');
    importScripts('grab-config-store.js');
}

(function initNjuAuthSessionPrewarmer(global) {
    'use strict';

    const AUTH_LOGIN_URL = 'https://authserver.nju.edu.cn/authserver/login';
    const AUTH_LOGIN_PATH = '/authserver/login';
    const PREWARM_ENABLED_KEY = 'nju_auth_prewarm_enabled';
    const STATE_KEY = 'nju_auth_prewarm_state';
    const SESSION_PASS_KEY = 'nju_session_pass';
    const PASS_SESSION_ONLY_KEY = 'nju_pass_session_only';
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

    function isEligible(settings) {
        return settings?.[PREWARM_ENABLED_KEY] === true
            && settings.nju_enabled !== false
            && settings.nju_auto_click !== false
            && Boolean(String(settings.nju_user || '').trim())
            && Boolean(settings.nju_pass);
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
                attempted: options.attempted ?? state.attempted,
                suppressed: options.suppressed ?? state.suppressed
            });
            await clearTimeoutAlarm();
            return next;
        }

        async function start(reason = 'startup') {
            const claim = await enqueue(async () => {
                const state = await readState();
                const settings = await deps.getSettings();
                if (!isEligible(settings)) {
                    const next = await writeState({
                        ...state,
                        phase: settings?.[PREWARM_ENABLED_KEY] === true ? 'idle' : 'disabled',
                        attempted: false,
                        suppressed: false,
                        reason: settings?.[PREWARM_ENABLED_KEY] === true
                            ? '等待统一认证自动提交或账号配置'
                            : '功能未开启'
                    });
                    return { proceed: false, state: next };
                }
                if (state.suppressed || state.attempted || state.phase === 'running') {
                    return { proceed: false, state };
                }

                const runId = state.runId + 1;
                const runningState = await writeState({
                    ...state,
                    phase: 'running',
                    attempted: true,
                    runId,
                    startedAt: deps.now(),
                    reason: reason === 'startup' ? '正在准备无感登录' : '正在后台准备无感登录'
                });
                if (typeof deps.scheduleTimeoutAlarm === 'function') await deps.scheduleTimeoutAlarm();
                return { proceed: true, runId, settings, state: runningState };
            });

            if (!claim.proceed) return claim.state;

            let result;
            try {
                result = await deps.authenticate(claim.settings);
            } catch (error) {
                result = {
                    ok: false,
                    attention: error?.name !== 'AbortError',
                    error: error?.name === 'AbortError' ? '后台认证已取消' : '后台认证请求失败，本次不会重试'
                };
            }

            return enqueue(async () => {
                const current = await readState();
                if (current.runId !== claim.runId || current.phase !== 'running') return current;
                if (result?.ok) {
                    return finish(current, 'ready', result.alreadyAuthenticated
                        ? '统一认证会话已经可用'
                        : '统一认证会话已准备');
                }
                return finish(
                    current,
                    result?.attention ? 'attention' : 'failed',
                    result?.error || '后台认证未完成，本次不会重试'
                );
            });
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
                        suppressed: state.suppressed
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
            resumeWhenWindowAvailable,
            cancel,
            handlePageEvent,
            handleTabRemoved,
            handleTimeoutAlarm,
            reconcileSettings,
            getState: () => enqueue(readState)
        });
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
        createAuthSessionPrewarmer
    });

    if (!global.chrome?.runtime || !global.chrome?.storage?.local || !global.chrome?.storage?.session) return;

    const chromeApi = global.chrome;
    const backgroundLogin = global.NjuAuthBackgroundLogin?.createAuthBackgroundLogin({
        fetchImpl: global.fetch.bind(global),
        sliderRuntime: global.NjuAuthSliderCaptcha
    });
    let activeAbortController = null;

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
        publishState: async state => {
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
