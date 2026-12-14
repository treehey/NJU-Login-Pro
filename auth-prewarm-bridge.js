// A visible auth page preempts optional background-only SSO preparation,
// and explicit logout pauses automatic re-login across tabs for a short cooldown.
(function initNjuAuthPrewarmBridge(global) {
    'use strict';

    const AUTH_LOGIN_PATH = '/authserver/login';
    const AUTH_LOGOUT_PATH = '/authserver/logout';
    const PREWARM_ENABLED_KEY = 'nju_auth_prewarm_enabled';
    const authCommon = global.NjuAuthCommon;

    function report(payload) {
        try {
            global.chrome?.runtime?.sendMessage?.({ action: 'authPrewarmPageEvent', ...payload })?.catch?.(() => {});
        } catch {
            // The bridge must never affect a normal authserver login.
        }
    }

    function markExplicitLogout() {
        authCommon?.markLogoutPause?.(global.sessionStorage);
        try {
            global.chrome?.runtime?.sendMessage?.({ action: 'authLogoutDetected' })?.catch?.(() => {});
        } catch {
            // Ignore unavailable runtime messaging.
        }
        try {
            global.chrome?.runtime?.sendMessage?.({ action: 'authPrewarmLogout' })?.catch?.(() => {});
        } catch {
            // Ignore unavailable runtime messaging.
        }
    }

    async function start() {
        const path = global.location?.pathname || '';
        // 无论是否开启无感登录，只要访问退出路径都记录退登冷静期，防止跳回登录页后被瞬间反向自动重登。
        if (path === AUTH_LOGOUT_PATH || path.toLowerCase().includes('/logout')) {
            markExplicitLogout();
            return;
        }

        if (!global.chrome?.storage?.local || !global.chrome?.runtime) return;
        const settings = await global.chrome.storage.local.get([PREWARM_ENABLED_KEY]);
        if (settings[PREWARM_ENABLED_KEY] !== true) return;

        if (path === AUTH_LOGIN_PATH) report({ kind: 'page', path });
    }

    start().catch(() => {});
})(typeof globalThis !== 'undefined' ? globalThis : window);
