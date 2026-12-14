// auth-common.js
// 统一身份认证共享规则：目标服务识别与排除、服务端错误分类、主动退登冷静期与脱敏登录摘要。
(function initNjuAuthCommon(global) {
    'use strict';

    const AUTH_ORIGIN = 'https://authserver.nju.edu.cn';
    const AUTH_LOGIN_PATH = '/authserver/login';
    const AUTH_LOGOUT_PATH = '/authserver/logout';
    const EXCLUDED_HOSTS_KEY = 'nju_auth_excluded_hosts';
    const AUTH_HISTORY_KEY = 'nju_auth_history_v1';
    const UI_THEME_KEY = 'nju_ui_theme';
    const LOGOUT_PAUSE_STORAGE_KEY = 'nju_auth_logout_pause_v1';
    const SUBMIT_GUARD_STORAGE_KEY = 'nju_auth_submit_guard_v1';
    const PEER_RELOAD_GUARD_STORAGE_KEY = 'nju_auth_peer_reload_v1';
    const LOGOUT_PAUSE_WINDOW_MS = 30000;
    const LOGOUT_TEXT_PATTERN = /^(?:安全)?退出(?:登录)?$|^注销(?:登录)?$|^logout$|^sign\s*out$/i;
    const LOGOUT_ATTR_PATTERN = /(?:^|[^a-z])(?:logout|logoff|signout)(?:[^a-z]|$)/i;
    const MAX_EXCLUDED_HOSTS = 50;
    const MAX_AUTH_HISTORY = 6;

    const AUTH_ERROR_SELECTORS = Object.freeze([
        '#showErrorTip',
        '#msg',
        '#errormsg',
        '.auth_error',
        '.login-error',
        '.error-tip',
        '.form-error'
    ]);

    const AUTH_ERROR_PATTERN = /用户名或密码|密码(?:有误|错误|不正确)|账号.*(?:锁定|冻结|异常|不存在)|账户.*(?:锁定|冻结)|登录失败|认证失败|多次失败|请.*分钟后再试|已锁定/;
    const AUTH_LOCKED_PATTERN = /(?:账号|账户).*(?:锁定|冻结)|已锁定|多次失败|请.*分钟后再试/;
    const AUTH_PASSWORD_CHANGE_PATTERN = /修改密码|弱密码|密码已过期|初始密码|重置密码/;
    const AUTH_MFA_PATTERN = /短信验证|动态口令|二次验证|绑定手机|双因素|安全手机/;

    // 常用南大校内服务映射（仅用于友好显示与快捷入口，不请求或读取任何第三方内容）。
    const CAMPUS_SERVICES = Object.freeze([
        Object.freeze({ host: 'ehall.nju.edu.cn', label: '网上办事大厅', url: 'https://ehall.nju.edu.cn/' }),
        Object.freeze({ host: 'xk.nju.edu.cn', label: '本科生选课', url: 'https://xk.nju.edu.cn/' }),
        Object.freeze({ host: 'jw.nju.edu.cn', label: '本科教务', url: 'https://jw.nju.edu.cn/' }),
        Object.freeze({ host: 'teaching.applysquare.com', label: '教学立方', url: 'https://teaching.applysquare.com/' }),
        Object.freeze({ host: 'canvas.nju.edu.cn', label: 'Canvas', url: 'https://canvas.nju.edu.cn/' }),
        Object.freeze({ host: 'yjs.nju.edu.cn', label: '研究生系统', url: 'https://yjs.nju.edu.cn/' }),
        Object.freeze({ host: 'mail.nju.edu.cn', label: '南大邮箱', url: 'https://mail.nju.edu.cn/' }),
        Object.freeze({ host: 'lib.nju.edu.cn', label: '图书馆', url: 'https://lib.nju.edu.cn/' }),
        Object.freeze({ host: 'p.nju.edu.cn', label: '校园网认证', url: 'https://p.nju.edu.cn/' }),
        Object.freeze({ host: 'cw.nju.edu.cn', label: '财务平台', url: 'https://cw.nju.edu.cn/' }),
        Object.freeze({ host: 'box.nju.edu.cn', label: '南大云盘', url: 'https://box.nju.edu.cn/' }),
        Object.freeze({ host: 'authserver.nju.edu.cn', label: '统一身份认证', url: `${AUTH_ORIGIN}${AUTH_LOGIN_PATH}` })
    ]);

    const SERVICE_HOST_LABEL_MAP = new Map(CAMPUS_SERVICES.map(item => [item.host, item.label]));

    function decodeHtmlEntities(value) {
        return String(value || '')
            .replace(/&amp;/gi, '&')
            .replace(/&quot;/gi, '"')
            .replace(/&#(?:39|x27);/gi, "'")
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
            .replace(/&#x([\da-f]+);/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)));
    }

    function stripHtmlTags(html) {
        return decodeHtmlEntities(String(html || '').replace(/<[^>]+>/g, ' '))
            .replace(/\s+/g, ' ')
            .trim();
    }

    function normalizeHostEntry(raw) {
        const text = String(raw || '').trim().toLowerCase();
        if (!text) return '';
        let candidate = text;
        if (candidate.includes('://')) {
            try {
                candidate = new URL(candidate).hostname.toLowerCase();
            } catch {
                return '';
            }
        } else {
            candidate = candidate.split('/')[0].split('?')[0].split('#')[0].split(':')[0];
        }
        candidate = candidate.replace(/^\*\.?/, '').replace(/^\.+|\.+$/g, '');
        if (!candidate || !/^[a-z0-9.-]+$/.test(candidate) || !candidate.includes('.')) return '';
        return candidate.slice(0, 120);
    }

    function normalizeExcludedHosts(input) {
        const rawList = Array.isArray(input)
            ? input
            : String(input || '').split(/[\s,;，；]+/);
        const seen = new Set();
        const result = [];
        for (const item of rawList) {
            const host = normalizeHostEntry(item);
            if (!host || seen.has(host)) continue;
            seen.add(host);
            result.push(host);
            if (result.length >= MAX_EXCLUDED_HOSTS) break;
        }
        return result;
    }

    function describeAuthService(urlOrSearch) {
        let search = '';
        try {
            const raw = String(urlOrSearch || '').trim();
            if (!raw) return { host: '', label: '统一身份认证', serviceUrl: '' };
            if (raw.startsWith('?')) {
                search = raw;
            } else {
                search = new URL(raw, AUTH_ORIGIN).search;
            }
        } catch {
            return { host: '', label: '统一身份认证', serviceUrl: '' };
        }

        const params = new URLSearchParams(search);
        const rawService = params.get('service') || params.get('redirect') || '';
        if (!rawService) {
            return { host: 'authserver.nju.edu.cn', label: '统一身份认证', serviceUrl: '' };
        }
        try {
            const parsed = new URL(rawService, AUTH_ORIGIN);
            const host = parsed.hostname.toLowerCase();
            let label = SERVICE_HOST_LABEL_MAP.get(host) || '';
            if (!label) {
                for (const item of CAMPUS_SERVICES) {
                    if (host.endsWith(`.${item.host}`)) {
                        label = item.label;
                        break;
                    }
                }
            }
            return {
                host,
                label: label || host,
                serviceUrl: `${parsed.origin}${parsed.pathname}`
            };
        } catch {
            return { host: '', label: '统一身份认证', serviceUrl: '' };
        }
    }

    function isServiceExcluded(urlOrSearch, excludedHosts) {
        const info = describeAuthService(urlOrSearch);
        const hosts = normalizeExcludedHosts(excludedHosts);
        if (!info.host || hosts.length === 0) {
            return { excluded: false, host: info.host, label: info.label };
        }
        const excluded = hosts.some(rule => info.host === rule || info.host.endsWith(`.${rule}`));
        return { excluded, host: info.host, label: info.label };
    }

    function detectAuthServerError(doc = global.document) {
        if (!doc?.querySelectorAll) return '';
        for (const selector of AUTH_ERROR_SELECTORS) {
            const elements = doc.querySelectorAll(selector);
            for (const element of elements) {
                const style = global.getComputedStyle ? global.getComputedStyle(element) : null;
                if (style && (style.display === 'none' || style.visibility === 'hidden')) continue;
                const text = String(element.textContent || '').replace(/\s+/g, ' ').trim();
                if (text && (AUTH_ERROR_PATTERN.test(text) || AUTH_PASSWORD_CHANGE_PATTERN.test(text) || AUTH_MFA_PATTERN.test(text))) {
                    return text.slice(0, 120);
                }
            }
        }
        return '';
    }

    function classifyAuthErrorText(rawText) {
        const text = String(rawText || '').replace(/\s+/g, ' ').trim().slice(0, 140);
        if (!text) return null;
        if (AUTH_LOCKED_PATTERN.test(text)) {
            return { code: 'ACCOUNT_LOCKED', message: text, needsCredentialUpdate: false };
        }
        if (AUTH_PASSWORD_CHANGE_PATTERN.test(text)) {
            return { code: 'PASSWORD_CHANGE_REQUIRED', message: text, needsCredentialUpdate: true };
        }
        if (AUTH_MFA_PATTERN.test(text)) {
            return { code: 'MFA_REQUIRED', message: text, needsCredentialUpdate: false };
        }
        if (AUTH_ERROR_PATTERN.test(text)) {
            const isCreds = /用户名或密码|密码(?:有误|错误|不正确)/.test(text);
            return {
                code: isCreds ? 'INVALID_CREDENTIALS' : 'AUTH_REJECTED',
                message: text,
                needsCredentialUpdate: isCreds
            };
        }
        return null;
    }

    function classifyAuthHtmlResponse(html) {
        const source = String(html || '');
        if (!source) return null;
        const patterns = [
            /<[^>]+id\s*=\s*["'](?:showErrorTip|msg|errormsg)["'][^>]*>([\s\S]*?)<\/[a-z0-9]+>/gi,
            /<[^>]+class\s*=\s*["'][^"']*(?:auth_error|login-error|error-tip|form-error)[^"']*["'][^>]*>([\s\S]*?)<\/[a-z0-9]+>/gi
        ];
        for (const pattern of patterns) {
            for (const match of source.matchAll(pattern)) {
                const text = stripHtmlTags(match[1]);
                if (!text) continue;
                const classified = classifyAuthErrorText(text);
                if (classified) return classified;
                if (text.length >= 4 && text.length <= 120) {
                    return { code: 'AUTH_REJECTED', message: text, needsCredentialUpdate: false };
                }
            }
        }
        if (AUTH_PASSWORD_CHANGE_PATTERN.test(source)) {
            return {
                code: 'PASSWORD_CHANGE_REQUIRED',
                message: '学校要求修改或重置密码，请前往认证页完成处理',
                needsCredentialUpdate: true
            };
        }
        if (AUTH_MFA_PATTERN.test(source)) {
            return {
                code: 'MFA_REQUIRED',
                message: '本次登录需要短信或二次安全验证，请在认证页手动完成',
                needsCredentialUpdate: false
            };
        }
        return null;
    }

    function isLogoutReferrer(referrer, currentUrl = '') {
        if (currentUrl) {
            try {
                const parsedCurrent = new URL(String(currentUrl), AUTH_ORIGIN);
                if (LOGOUT_ATTR_PATTERN.test(`${parsedCurrent.pathname}${parsedCurrent.search}`)) {
                    return true;
                }
            } catch {}
        }
        if (!referrer) return false;
        try {
            const parsed = new URL(String(referrer));
            const host = parsed.hostname.toLowerCase();
            const pathname = parsed.pathname.toLowerCase();
            // 从统一认证已登录页面（非 /authserver/login，如 /authserver/index.do 或 /authserver/logout）
            // 跳回登录页，本质上只发生在主动退出登录或会话注销场景（302 跳转会丢失 /logout 路径）。
            if (host === 'authserver.nju.edu.cn' && pathname !== AUTH_LOGIN_PATH) {
                return true;
            }
            if ((host === 'nju.edu.cn' || host.endsWith('.nju.edu.cn'))
                && LOGOUT_ATTR_PATTERN.test(`${pathname}${parsed.search}`)) {
                return true;
            }
            return false;
        } catch {
            return false;
        }
    }

    function isLogoutControlElement(target) {
        if (!target || typeof target !== 'object') return false;
        const candidate = typeof target.closest === 'function'
            ? target.closest('a, button, [role="button"], [onclick], input[type="button"], input[type="submit"], li, [id*="logout" i], [class*="logout" i], [title*="退出"], [title*="注销"]') || target
            : target;
        const attrs = [
            candidate.getAttribute?.('href'),
            candidate.getAttribute?.('onclick'),
            candidate.getAttribute?.('data-action'),
            candidate.getAttribute?.('action'),
            candidate.id,
            typeof candidate.className === 'string' ? candidate.className : '',
            candidate.getAttribute?.('title'),
            candidate.getAttribute?.('aria-label')
        ].filter(Boolean).join(' ');
        if (LOGOUT_ATTR_PATTERN.test(attrs) || /(?:安全)?退出(?:登录)?|注销/.test(attrs)) {
            return true;
        }
        const text = String(candidate.textContent || candidate.value || '').replace(/\s+/g, ' ').trim();
        return text.length > 0 && text.length <= 16 && LOGOUT_TEXT_PATTERN.test(text);
    }

    function markLogoutPause(storage = global.sessionStorage, now = Date.now(), windowMs = LOGOUT_PAUSE_WINDOW_MS) {
        const until = Math.max(0, Number(now) || Date.now()) + Math.max(1000, Number(windowMs) || LOGOUT_PAUSE_WINDOW_MS);
        try {
            storage?.setItem?.(LOGOUT_PAUSE_STORAGE_KEY, JSON.stringify({ until, at: now }));
        } catch {
            // Ignore storage restrictions.
        }
        return until;
    }

    function readLogoutPause(storage = global.sessionStorage, now = Date.now()) {
        try {
            const raw = storage?.getItem?.(LOGOUT_PAUSE_STORAGE_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            const until = Number(parsed?.until) || 0;
            if (!until || until <= now) {
                storage?.removeItem?.(LOGOUT_PAUSE_STORAGE_KEY);
                return null;
            }
            return { until, remainingMs: until - now };
        } catch {
            return null;
        }
    }

    function clearLogoutPause(storage = global.sessionStorage) {
        try {
            storage?.removeItem?.(LOGOUT_PAUSE_STORAGE_KEY);
        } catch {
            // Ignore storage restrictions.
        }
    }

    function normalizeAuthEvent(event) {
        const source = event && typeof event === 'object' ? event : {};
        const duration = Number(source.durationMs);
        return Object.freeze({
            at: Math.max(0, Number(source.at) || Date.now()),
            source: source.source === 'prewarm' ? 'prewarm' : 'page',
            serviceLabel: String(source.serviceLabel || '统一身份认证').slice(0, 60),
            serviceHost: String(source.serviceHost || '').slice(0, 100),
            status: ['success', 'skipped', 'cancelled', 'blocked', 'fallback', 'failed'].includes(source.status)
                ? source.status
                : 'failed',
            durationMs: Number.isFinite(duration) && duration >= 0 ? Math.round(duration) : 0,
            needsCaptcha: typeof source.needsCaptcha === 'boolean' ? source.needsCaptcha : null,
            reason: String(source.reason || '').replace(/\s+/g, ' ').trim().slice(0, 120)
        });
    }

    function normalizeTheme(value) {
        return value === 'dark' || value === 'light' ? value : 'system';
    }

    global.NjuAuthCommon = Object.freeze({
        AUTH_ORIGIN,
        AUTH_LOGIN_PATH,
        AUTH_LOGOUT_PATH,
        EXCLUDED_HOSTS_KEY,
        AUTH_HISTORY_KEY,
        UI_THEME_KEY,
        LOGOUT_PAUSE_STORAGE_KEY,
        SUBMIT_GUARD_STORAGE_KEY,
        PEER_RELOAD_GUARD_STORAGE_KEY,
        LOGOUT_PAUSE_WINDOW_MS,
        MAX_AUTH_HISTORY,
        AUTH_ERROR_SELECTORS,
        AUTH_ERROR_PATTERN,
        CAMPUS_SERVICES,
        normalizeHostEntry,
        normalizeExcludedHosts,
        describeAuthService,
        isServiceExcluded,
        detectAuthServerError,
        classifyAuthErrorText,
        classifyAuthHtmlResponse,
        isLogoutReferrer,
        isLogoutControlElement,
        markLogoutPause,
        readLogoutPause,
        clearLogoutPause,
        normalizeAuthEvent,
        normalizeTheme
    });
})(typeof globalThis !== 'undefined' ? globalThis : window);
