// A visible auth page preempts optional background-only SSO preparation,
// clears login retry guards on authenticated pages, and intercepts explicit
// logout clicks/navigations (even before 302 redirects) to prevent auto re-login.
(function initNjuAuthPrewarmBridge(global) {
    'use strict';

    const AUTH_LOGIN_PATH = '/authserver/login';
    const AUTH_LOGOUT_PATH = '/authserver/logout';
    const PREWARM_ENABLED_KEY = 'nju_auth_prewarm_enabled';
    const authCommon = global.NjuAuthCommon;
    const SUBMIT_GUARD_KEY = authCommon?.SUBMIT_GUARD_STORAGE_KEY || 'nju_auth_submit_guard_v1';
    const PEER_RELOAD_KEY = authCommon?.PEER_RELOAD_GUARD_STORAGE_KEY || 'nju_auth_peer_reload_v1';

    function sendSafe(payload) {
        try {
            global.chrome?.runtime?.sendMessage?.(payload)?.catch?.(() => {});
        } catch {
            // The bridge must never affect a normal authserver login.
        }
    }

    function report(payload) {
        sendSafe({ action: 'authPrewarmPageEvent', ...payload });
    }

    function clearTransientLoginGuards() {
        try {
            global.sessionStorage?.removeItem?.(SUBMIT_GUARD_KEY);
            global.sessionStorage?.removeItem?.(PEER_RELOAD_KEY);
        } catch {
            // Ignore storage restrictions.
        }
    }

    function markExplicitLogout() {
        clearTransientLoginGuards();
        authCommon?.markLogoutPause?.(global.sessionStorage);
        sendSafe({ action: 'authLogoutDetected' });
        sendSafe({ action: 'authPrewarmLogout' });
    }

    function watchAuthenticatedLogoutClicks() {
        const doc = global.document;
        if (!doc?.addEventListener) return;
        const handleIntent = event => {
            if (event?.isTrusted === false) return;
            if (authCommon?.isLogoutControlElement?.(event?.target)) {
                markExplicitLogout();
            }
        };
        // 在捕获阶段监听 pointerdown/click/submit，赶在 302 跳转离开页面之前落盘退登标记。
        doc.addEventListener('pointerdown', handleIntent, true);
        doc.addEventListener('click', handleIntent, true);
        doc.addEventListener('submit', event => {
            const action = String(event?.target?.getAttribute?.('action') || '');
            if (/logout|logoff|signout/i.test(action)) markExplicitLogout();
        }, true);
    }

    async function start() {
        const path = global.location?.pathname || '';
        // 无论是否开启无感登录，只要访问退出路径都记录退登冷静期，防止跳回登录页后被瞬间反向自动重登。
        if (path === AUTH_LOGOUT_PATH || path.toLowerCase().includes('/logout')) {
            markExplicitLogout();
            return;
        }

        // 已进入统一认证登录后的页面（如 /authserver/index.do）：
        // 1. 清除防循环计数与单次重刷标记，避免正常“登录 -> 退出 -> 再登录”误触锁号保护；
        // 2. 通知后台本标签页真正认证成功（供并发多标签页协调使用）；
        // 3. 捕获页面“退出/注销”按钮点击，防止 302 /authserver/logout 逃逸检测。
        if (path && path !== AUTH_LOGIN_PATH) {
            clearTransientLoginGuards();
            sendSafe({ action: 'authLoginSucceeded' });
            watchAuthenticatedLogoutClicks();
            return;
        }

        if (!global.chrome?.storage?.local || !global.chrome?.runtime) return;
        const settings = await global.chrome.storage.local.get([PREWARM_ENABLED_KEY]);
        if (settings[PREWARM_ENABLED_KEY] !== true) return;

        if (path === AUTH_LOGIN_PATH) report({ kind: 'page', path });
    }

    start().catch(() => {});
})(typeof globalThis !== 'undefined' ? globalThis : window);
