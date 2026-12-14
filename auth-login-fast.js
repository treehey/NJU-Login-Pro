// Starts the current authserver slider flow before document_idle so the
// server-required verification delay overlaps with page rendering.
(function initNjuAuthLoginFastPath(global) {
    'use strict';

    const AUTH_LOGIN_PATH = '/authserver/login';
    const SETTINGS_KEYS = ['nju_enabled', 'nju_user', 'nju_pass', 'nju_pass_session_only', 'nju_auto_click'];
    const SESSION_CREDENTIAL_ACTION = 'getSessionCredentials';
    const SUBMIT_GUARD_KEY = 'nju_auth_submit_guard_v1';
    const SUBMIT_GUARD_WINDOW_MS = 60000;
    const SUBMIT_GUARD_MAX_ATTEMPTS = 2;
    const DEFAULT_SHIELD_LEASE_MS = 15000;
    const AUTH_ERROR_SELECTORS = [
        '#showErrorTip',
        '#msg',
        '#errormsg',
        '.auth_error',
        '.login-error',
        '.error-tip',
        '.form-error'
    ];
    const AUTH_ERROR_PATTERN = /用户名或密码|密码(?:有误|错误|不正确)|账号.*(?:锁定|冻结|异常|不存在)|账户.*(?:锁定|冻结)|登录失败|认证失败|多次失败|请.*分钟后再试|已锁定/;
    const timings = {};
    const snapshot = { phase: 'starting', sliderDetected: false };

    function now() {
        return global.performance?.now?.() || Date.now();
    }

    function mark(name) {
        timings[name] = now();
    }

    function readSubmitGuard() {
        try {
            const raw = global.sessionStorage?.getItem(SUBMIT_GUARD_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object') return null;
            const lastAt = Number(parsed.lastAt) || 0;
            if (!lastAt || Date.now() - lastAt > SUBMIT_GUARD_WINDOW_MS) {
                global.sessionStorage?.removeItem(SUBMIT_GUARD_KEY);
                return null;
            }
            return {
                username: String(parsed.username || ''),
                count: Math.max(0, Math.floor(Number(parsed.count) || 0)),
                lastAt
            };
        } catch {
            return null;
        }
    }

    function isAuthLoopBlocked(username) {
        const normalized = String(username || '').trim();
        if (!normalized) return false;
        const guard = readSubmitGuard();
        return Boolean(guard && guard.username === normalized && guard.count >= SUBMIT_GUARD_MAX_ATTEMPTS);
    }

    function recordAuthSubmitAttempt(username) {
        const normalized = String(username || '').trim();
        if (!normalized) return;
        try {
            const previous = readSubmitGuard();
            const count = previous && previous.username === normalized ? previous.count + 1 : 1;
            global.sessionStorage?.setItem(SUBMIT_GUARD_KEY, JSON.stringify({
                username: normalized,
                count,
                lastAt: Date.now()
            }));
        } catch {
            // sessionStorage may be restricted in private/test environments.
        }
    }

    function clearAuthSubmitGuard() {
        try {
            global.sessionStorage?.removeItem(SUBMIT_GUARD_KEY);
        } catch {
            // Ignore storage errors.
        }
    }

    function detectAuthServerError(doc = global.document) {
        if (!doc?.querySelectorAll) return '';
        for (const selector of AUTH_ERROR_SELECTORS) {
            const elements = doc.querySelectorAll(selector);
            for (const element of elements) {
                const style = global.getComputedStyle ? global.getComputedStyle(element) : null;
                if (style && (style.display === 'none' || style.visibility === 'hidden')) continue;
                const text = String(element.textContent || '').replace(/\s+/g, ' ').trim();
                if (text && AUTH_ERROR_PATTERN.test(text)) {
                    return text.slice(0, 120);
                }
            }
        }
        return '';
    }

    async function resolveSettingsPassword(settings) {
        if (settings?.nju_pass) return String(settings.nju_pass);
        if (settings?.nju_pass_session_only !== true || !global.chrome?.runtime?.sendMessage) return '';
        try {
            const response = await global.chrome.runtime.sendMessage({ action: SESSION_CREDENTIAL_ACTION });
            return response?.ok && response.password ? String(response.password) : '';
        } catch {
            return '';
        }
    }

    function injectAIOverlayStyle() {
        const doc = global.document;
        if (!doc || doc.getElementById('nju-auth-ai-overlay-style')) return;
        const style = doc.createElement('style');
        style.id = 'nju-auth-ai-overlay-style';
        style.textContent = `
            html[data-nju-ai-status] form#pwdFromId {
                position: relative !important;
                pointer-events: none !important;
            }
            /* Glassy Overlay Base */
            html[data-nju-ai-status] form#pwdFromId::before {
                content: "";
                position: absolute;
                inset: -20px -28px;
                z-index: 9998;
                background: rgba(12, 12, 15, 0.45);
                backdrop-filter: blur(16px) saturate(120%);
                -webkit-backdrop-filter: blur(16px) saturate(120%);
                border-radius: 16px;
                box-shadow: 
                    inset 0 0 0 1px rgba(255, 255, 255, 0.06),
                    inset 0 0 20px rgba(171, 142, 230, 0.08),
                    0 16px 40px rgba(0, 0, 0, 0.3);
            }
            /* Shimmering Text Layer */
            html[data-nju-ai-status] form#pwdFromId::after {
                content: var(--nju-ai-msg, "正在安全验证…");
                position: absolute;
                inset: 0;
                z-index: 9999;
                display: flex;
                align-items: center;
                justify-content: center;
                font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
                font-size: 15px;
                font-weight: 600;
                letter-spacing: 1px;
                /* AI Shimmer Gradient */
                background: linear-gradient(
                    110deg,
                    #8e8e93 0%,
                    #ffffff 40%,
                    #d1bdfa 50%,
                    #ffffff 60%,
                    #8e8e93 100%
                );
                background-size: 200% auto;
                -webkit-background-clip: text;
                -webkit-text-fill-color: transparent;
                animation: nju-ai-text-shimmer 2s linear infinite;
            }
            /* Pulsing Edge Animation for Loading */
            @keyframes nju-ai-pulse {
                0% { box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.06), inset 0 0 20px rgba(171, 142, 230, 0.05), 0 16px 40px rgba(0, 0, 0, 0.3); }
                50% { box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.15), inset 0 0 40px rgba(171, 142, 230, 0.25), 0 16px 40px rgba(0, 0, 0, 0.4); }
                100% { box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.06), inset 0 0 20px rgba(171, 142, 230, 0.05), 0 16px 40px rgba(0, 0, 0, 0.3); }
            }
            html[data-nju-ai-status="loading"] form#pwdFromId::before {
                animation: nju-ai-pulse 2s ease-in-out infinite;
            }
            /* Success State */
            html[data-nju-ai-status="success"] form#pwdFromId::before {
                box-shadow: inset 0 0 0 1px rgba(52, 199, 89, 0.25), inset 0 0 30px rgba(52, 199, 89, 0.15), 0 16px 40px rgba(0, 0, 0, 0.3);
                animation: none;
            }
            html[data-nju-ai-status="success"] form#pwdFromId::after {
                background: none;
                -webkit-text-fill-color: #34c759;
                animation: none;
                text-shadow: 0 0 12px rgba(52, 199, 89, 0.3);
            }
            /* Error State */
            html[data-nju-ai-status="error"] form#pwdFromId::before {
                box-shadow: inset 0 0 0 1px rgba(255, 59, 48, 0.25), inset 0 0 30px rgba(255, 59, 48, 0.15), 0 16px 40px rgba(0, 0, 0, 0.3);
                animation: none;
            }
            html[data-nju-ai-status="error"] form#pwdFromId::after {
                background: none;
                -webkit-text-fill-color: #ff3b30;
                animation: none;
                text-shadow: 0 0 12px rgba(255, 59, 48, 0.3);
            }
            @keyframes nju-ai-text-shimmer {
                to { background-position: -200% center; }
            }
            @media (prefers-reduced-motion: reduce) {
                html[data-nju-ai-status] form#pwdFromId::before,
                html[data-nju-ai-status] form#pwdFromId::after {
                    animation: none !important;
                }
            }
            html[data-nju-ai-status] {
                cursor: wait !important;
            }
        `;
        const root = doc.head || doc.documentElement;
        if (root) root.appendChild(style);
    }

    let statusTimer = null;
    function setAIStatus(message, status = 'loading', autoHideMs = DEFAULT_SHIELD_LEASE_MS) {
        if (statusTimer) {
            clearTimeout(statusTimer);
            statusTimer = null;
        }
        injectAIOverlayStyle();
        const root = global.document?.documentElement;
        if (!root) return;

        // 使用 JSON.stringify 转义 CSS 字符串，防止引号或反斜杠破坏样式规则。
        root.style.setProperty('--nju-ai-msg', JSON.stringify(String(message || '')));
        root.setAttribute('data-nju-ai-status', status);

        const leaseMs = Number(autoHideMs) > 0 ? Number(autoHideMs) : DEFAULT_SHIELD_LEASE_MS;
        statusTimer = setTimeout(() => {
            unlockLoginForm();
        }, leaseMs);
    }

    function lockLoginForm() {
        // Now handled entirely by setAIStatus and CSS with a bounded lease.
    }

    function unlockLoginForm() {
        if (statusTimer) {
            clearTimeout(statusTimer);
            statusTimer = null;
        }
        const root = global.document?.documentElement;
        if (!root) return;
        root.removeAttribute('data-nju-ai-status');
        root.style?.removeProperty('--nju-ai-msg');
    }

    function isSliderCaptchaPage() {
        const sliderContainer = global.document.getElementById('sliderCaptchaDiv');
        if (!sliderContainer) return false;
        return Array.from(global.document.scripts).some(script => /captchaSwitch\s*=\s*["']2["']/.test(script.textContent || ''));
    }

    function waitForSliderCaptchaPage() {
        if (isSliderCaptchaPage()) return Promise.resolve(true);
        return new Promise(resolve => {
            let settled = false;
            const finish = isSlider => {
                if (settled) return;
                settled = true;
                observer.disconnect();
                resolve(isSlider);
            };
            const observer = new global.MutationObserver(() => {
                if (isSliderCaptchaPage()) finish(true);
            });
            observer.observe(global.document, { childList: true, subtree: true });
            global.document.addEventListener('DOMContentLoaded', () => finish(isSliderCaptchaPage()), { once: true });
        });
    }

    async function checkAuthserverNeedsCaptcha(username) {
        const endpoint = new URL(`/authserver/checkNeedCaptcha.htl?username=${encodeURIComponent(username)}`, global.location.origin);
        const response = await global.fetch(endpoint.href, {
            method: 'GET',
            credentials: 'include',
            headers: { 'X-Requested-With': 'XMLHttpRequest' }
        });
        if (!response.ok) throw new Error(`验证码状态检查失败 (${response.status})`);
        const result = await response.json();
        return Boolean(result?.isNeed);
    }

    async function start() {
        mark('started');
        if (global.location.pathname !== AUTH_LOGIN_PATH) return { kind: 'ignored' };

        const settings = await global.chrome.storage.local.get(SETTINGS_KEYS);
        const username = String(settings.nju_user || '').trim();
        const password = await resolveSettingsPassword(settings);
        if (settings.nju_enabled === false || settings.nju_auto_click === false || !username || !password) {
            snapshot.phase = 'skipped';
            return { kind: 'skipped' };
        }

        if (isAuthLoopBlocked(username)) {
            snapshot.phase = 'blocked';
            unlockLoginForm();
            return {
                kind: 'auth-blocked',
                username,
                error: '短时间内已多次自动提交登录，已暂停自动登录以防账号锁定，请核对密码后手动登录',
                timings: { ...timings }
            };
        }

        const earlyServerError = detectAuthServerError();
        if (earlyServerError) {
            snapshot.phase = 'blocked';
            unlockLoginForm();
            return {
                kind: 'auth-blocked',
                username,
                error: earlyServerError,
                timings: { ...timings }
            };
        }

        snapshot.phase = 'checking';
        mark('checking');
        lockLoginForm();
        setAIStatus('正在进行安全验证...', 'loading');

        const needsCaptchaPromise = checkAuthserverNeedsCaptcha(username)
            .then(needsCaptcha => ({ ok: true, needsCaptcha }))
            .catch(error => ({ ok: false, error }));
        const isSlider = await waitForSliderCaptchaPage();
        mark('sliderReady');
        if (!isSlider) {
            snapshot.phase = 'not-slider';
            unlockLoginForm();
            return { kind: 'not-slider' };
        }

        const serverError = detectAuthServerError();
        if (serverError) {
            snapshot.phase = 'blocked';
            unlockLoginForm();
            return {
                kind: 'auth-blocked',
                username,
                error: serverError,
                timings: { ...timings }
            };
        }

        snapshot.sliderDetected = true;
        const captchaCheck = await needsCaptchaPromise;
        if (!captchaCheck.ok) {
            unlockLoginForm();
            throw captchaCheck.error;
        }
        const needsCaptcha = captchaCheck.needsCaptcha;
        mark('checked');
        if (!needsCaptcha) {
            snapshot.phase = 'ready';
            setAIStatus('无需安全验证，正在登录...', 'success', 8000);
            return { kind: 'no-captcha', username, timings: { ...timings } };
        }

        const sliderRuntime = global.NjuAuthSliderCaptcha;
        if (!sliderRuntime?.solve) {
            unlockLoginForm();
            throw new Error('滑块认证运行时未加载');
        }

        snapshot.phase = 'opening';
        mark('solving');
        const sliderResult = await sliderRuntime.solve({
            attempts: 3,
            onStatus: state => {
                snapshot.phase = state.phase;
                mark(state.phase);
            }
        });
        mark('solved');
        snapshot.phase = sliderResult.ok ? 'ready' : 'failed';
        if (sliderResult.ok) {
            setAIStatus('安全验证通过，正在登录...', 'success', 8000);
        } else {
            unlockLoginForm();
        }
        return { kind: 'slider', username, sliderResult, timings: { ...timings } };
    }

    const resultPromise = start().catch(error => {
        snapshot.phase = 'error';
        // 异常路径必须立即释放表单遮罩，避免页面登录表单被永久锁死。
        unlockLoginForm();
        return { kind: 'error', error: error?.message || '快速登录初始化失败', timings: { ...timings } };
    });

    global.NjuAuthLoginFastPath = {
        getResult() {
            return resultPromise;
        },
        getSnapshot() {
            return { ...snapshot };
        },
        isShieldActive() {
            return Boolean(global.document?.documentElement?.hasAttribute('data-nju-ai-status'));
        },
        detectAuthServerError,
        isAuthLoopBlocked,
        recordAuthSubmitAttempt,
        clearAuthSubmitGuard,
        resolveSettingsPassword,
        unlock() {
            unlockLoginForm();
        }
    };
})(window);
