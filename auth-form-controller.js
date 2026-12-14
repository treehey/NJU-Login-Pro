// auth-form-controller.js
// 统一身份认证登录页表单控制器：消费快速通道结果、检查退登冷静期与错误熔断、支持手动接管与一键重试。
(function initNjuAuthFormController(global) {
    'use strict';

    const authCommon = global.NjuAuthCommon;
    const AUTH_LOGIN_PATH = authCommon?.AUTH_LOGIN_PATH || '/authserver/login';
    const FALLBACK_ERROR_SELECTORS = [
        '#showErrorTip',
        '#msg',
        '#errormsg',
        '.auth_error',
        '.login-error',
        '.error-tip',
        '.form-error'
    ];
    const FALLBACK_ERROR_PATTERN = /用户名或密码|密码(?:有误|错误|不正确)|账号.*(?:锁定|冻结|异常|不存在)|账户.*(?:锁定|冻结)|登录失败|认证失败|多次失败|请.*分钟后再试|已锁定/;
    let captchaStatusTimer = null;

    function getServiceInfo() {
        const href = global.location?.href || global.location?.search || '';
        return authCommon?.describeAuthService
            ? authCommon.describeAuthService(href)
            : { host: 'authserver.nju.edu.cn', label: '统一身份认证', serviceUrl: '' };
    }

    function reportAuthEvent(event) {
        if (!global.chrome?.runtime?.sendMessage) return;
        const serviceInfo = event.serviceInfo || getServiceInfo();
        const payload = authCommon?.normalizeAuthEvent
            ? authCommon.normalizeAuthEvent({
                at: Date.now(),
                source: 'page',
                serviceLabel: serviceInfo.label,
                serviceHost: serviceInfo.host,
                status: event.status,
                durationMs: event.durationMs,
                needsCaptcha: event.needsCaptcha,
                reason: event.reason
            })
            : {
                at: Date.now(),
                source: 'page',
                serviceLabel: serviceInfo.label,
                serviceHost: serviceInfo.host,
                status: event.status,
                durationMs: Math.max(0, Math.round(Number(event.durationMs) || 0)),
                needsCaptcha: typeof event.needsCaptcha === 'boolean' ? event.needsCaptcha : null,
                reason: String(event.reason || '').slice(0, 120)
            };
        try {
            global.chrome.runtime.sendMessage({ action: 'recordAuthAttempt', event: payload })?.catch?.(() => {});
        } catch {
            // 诊断埋点失败不影响登录主流程。
        }
    }

    function elapsedFromTimings(timings) {
        const started = Number(timings?.started);
        if (!Number.isFinite(started) || started <= 0) return 0;
        const current = global.performance?.now?.() || Date.now();
        return Math.max(0, Math.round(current - started));
    }

    function getCaptchaStatusNotice() {
        let notice = document.getElementById('nju-captcha-status-notice');
        if (notice) return notice;

        notice = document.createElement('div');
        notice.id = 'nju-captcha-status-notice';
        notice.setAttribute('role', 'status');
        notice.setAttribute('aria-live', 'polite');
        notice.style.cssText = [
            'position:fixed',
            'top:16px',
            'right:24px',
            'z-index:2147483647',
            'box-sizing:border-box',
            'display:none',
            'align-items:center',
            'gap:10px',
            'max-width:min(460px,calc(100vw - 48px))',
            'padding:10px 14px',
            'border:1px solid rgba(15,23,42,0.12)',
            'border-radius:999px',
            'background:rgba(250,251,253,0.94)',
            '-webkit-backdrop-filter:blur(20px) saturate(180%)',
            'backdrop-filter:blur(20px) saturate(180%)',
            'color:#1d1d1f',
            'font:600 13px/1.35 -apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif',
            'box-shadow:0 10px 30px rgba(0,0,0,0.12),0 1px 3px rgba(0,0,0,0.06)',
            'opacity:0',
            'transform:translateY(-16px) scale(0.95)',
            'transition:opacity .25s ease,transform .4s cubic-bezier(0.2, 0.8, 0.2, 1)'
        ].join(';');

        const indicator = document.createElement('span');
        indicator.dataset.njuCaptchaStatusIcon = 'true';
        indicator.style.cssText = 'box-sizing:border-box;flex:0 0 auto;width:16px;height:16px;border:2px solid rgba(0,122,255,0.2);border-top-color:#007aff;border-radius:50%;animation:njuCaptchaStatusSpin .75s linear infinite';

        const text = document.createElement('span');
        text.dataset.njuCaptchaStatusText = 'true';

        const actionBtn = document.createElement('button');
        actionBtn.type = 'button';
        actionBtn.dataset.njuCaptchaStatusAction = 'true';
        actionBtn.style.cssText = 'box-sizing:border-box;display:none;align-items:center;justify-content:center;flex:0 0 auto;margin:0;padding:5px 11px;border:0;border-radius:999px;background:#634798;color:#fff;font:600 12px/1.2 -apple-system,BlinkMacSystemFont,sans-serif;white-space:nowrap;cursor:pointer';

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.dataset.njuCaptchaStatusClose = 'true';
        closeBtn.setAttribute('aria-label', '关闭提示');
        closeBtn.style.cssText = 'box-sizing:border-box;display:none;align-items:center;justify-content:center;flex:0 0 auto;width:24px;height:24px;margin:0;padding:0;border:0;border-radius:50%;background:rgba(15,23,42,0.08);color:#4b5563;line-height:0;cursor:pointer';
        if (typeof document.createElementNS === 'function') {
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            svg.setAttribute('viewBox', '0 0 12 12');
            svg.setAttribute('width', '10');
            svg.setAttribute('height', '10');
            svg.setAttribute('aria-hidden', 'true');
            svg.style.cssText = 'display:block;pointer-events:none';
            const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            path.setAttribute('d', 'M2.25 2.25L9.75 9.75M9.75 2.25L2.25 9.75');
            path.setAttribute('stroke', 'currentColor');
            path.setAttribute('stroke-width', '1.75');
            path.setAttribute('stroke-linecap', 'round');
            svg.appendChild(path);
            closeBtn.appendChild(svg);
        } else {
            closeBtn.textContent = '×';
        }
        closeBtn.onclick = event => {
            event?.preventDefault?.();
            hideCaptchaStatus();
        };

        notice.append(indicator, text, actionBtn, closeBtn);
        document.body.appendChild(notice);

        if (!document.getElementById('nju-captcha-status-style')) {
            const style = document.createElement('style');
            style.id = 'nju-captcha-status-style';
            style.textContent = '@keyframes njuCaptchaStatusSpin{to{transform:rotate(360deg)}}';
            document.head.appendChild(style);
        }
        return notice;
    }

    function showCaptchaStatus(message, state = 'loading', autoHideMs = 0, action = null) {
        if (captchaStatusTimer) {
            clearTimeout(captchaStatusTimer);
            captchaStatusTimer = null;
        }

        const notice = getCaptchaStatusNotice();
        const indicator = notice.querySelector('[data-nju-captcha-status-icon]');
        const text = notice.querySelector('[data-nju-captcha-status-text]');
        const actionBtn = notice.querySelector?.('[data-nju-captcha-status-action]');
        const closeBtn = notice.querySelector?.('[data-nju-captcha-status-close]');
        const colors = {
            loading: '#634798',
            success: '#14804a',
            warning: '#9a6700',
            error: '#b42318'
        };

        text.textContent = message;
        if (state === 'loading') {
            indicator.textContent = '';
            indicator.style.cssText = 'flex:0 0 auto;width:18px;height:18px;border:2px solid #c8bedc;border-top-color:#634798;border-radius:50%;animation:njuCaptchaStatusSpin .75s linear infinite';
        } else {
            indicator.textContent = state === 'success' ? '\u2713' : state === 'warning' ? '!' : '\u00d7';
            indicator.style.cssText = `display:grid;place-items:center;flex:0 0 auto;width:18px;height:18px;border-radius:50%;background:${colors[state]};color:#fff;font:700 12px/18px system-ui`;
        }

        if (actionBtn) {
            if (action?.label && typeof action.onClick === 'function') {
                actionBtn.textContent = action.label;
                actionBtn.disabled = false;
                actionBtn.style.display = 'inline-flex';
                actionBtn.onclick = event => {
                    event?.preventDefault?.();
                    actionBtn.disabled = true;
                    action.onClick();
                };
            } else {
                actionBtn.style.display = 'none';
                actionBtn.onclick = null;
            }
        }
        if (closeBtn) {
            closeBtn.style.display = state !== 'loading' && autoHideMs === 0 ? 'inline-flex' : 'none';
        }

        notice.style.display = 'flex';
        requestAnimationFrame(() => {
            notice.style.opacity = '1';
            notice.style.transform = 'translateY(0)';
        });

        if (autoHideMs > 0) {
            captchaStatusTimer = setTimeout(hideCaptchaStatus, autoHideMs);
        }
    }

    function hideCaptchaStatus() {
        const notice = document.getElementById('nju-captcha-status-notice');
        if (!notice) return;
        notice.style.opacity = '0';
        notice.style.transform = 'translateY(-8px)';
        captchaStatusTimer = setTimeout(() => {
            notice.style.display = 'none';
        }, 180);
    }

    let isSolving = false; // 互斥锁，防止并发重复执行

    async function solveCaptcha(options = {}) {
        if (isSolving) {
            console.log("NJU 助手：识别正在进行中，跳过重复调用。");
            return;
        }
        isSolving = true;

        try {
            await _solveCaptchaImpl(options);
        } finally {
            isSolving = false;
        }
    }

    function isAuthserverLoginPage() {
        return window.location.pathname === AUTH_LOGIN_PATH;
    }

    function isVisibleElement(element) {
        if (!element || !element.isConnected) return false;
        const style = window.getComputedStyle(element);
        return element.getClientRects().length > 0
            && style.display !== 'none'
            && style.visibility !== 'hidden';
    }

    function detectAuthServerError() {
        const fromFastPath = window.NjuAuthLoginFastPath?.detectAuthServerError?.(document);
        if (fromFastPath) return fromFastPath;
        if (authCommon?.detectAuthServerError) return authCommon.detectAuthServerError(document);
        for (const selector of FALLBACK_ERROR_SELECTORS) {
            for (const element of document.querySelectorAll(selector)) {
                if (!isVisibleElement(element)) continue;
                const text = String(element.textContent || '').replace(/\s+/g, ' ').trim();
                if (text && FALLBACK_ERROR_PATTERN.test(text)) {
                    return text.slice(0, 120);
                }
            }
        }
        return '';
    }

    function isAuthLoopBlocked(username) {
        return Boolean(window.NjuAuthLoginFastPath?.isAuthLoopBlocked?.(username));
    }

    function recordAuthSubmitAttempt(username) {
        window.NjuAuthLoginFastPath?.recordAuthSubmitAttempt?.(username);
    }

    function unlockFastShield() {
        window.NjuAuthLoginFastPath?.unlock?.();
    }

    async function resolveSettingsPassword(settings) {
        if (settings?.nju_pass) return String(settings.nju_pass);
        if (window.NjuAuthLoginFastPath?.resolveSettingsPassword) {
            return window.NjuAuthLoginFastPath.resolveSettingsPassword(settings);
        }
        if (settings?.nju_pass_session_only !== true || !global.chrome?.runtime?.sendMessage) return '';
        try {
            const response = await global.chrome.runtime.sendMessage({ action: 'getSessionCredentials' });
            return response?.ok && response.password ? String(response.password) : '';
        } catch {
            return '';
        }
    }

    function findPasswordLoginContext() {
        // The live authserver page contains two forms with the same pwdFromId.
        // Select the rendered one and keep all duplicate-ID field queries form-scoped.
        const forms = Array.from(document.querySelectorAll('form#pwdFromId'));
        for (const form of forms) {
            if (!isVisibleElement(form)) continue;
            const username = form.querySelector('input[name="username"]');
            const password = form.querySelector('#password');
            const encryptedPassword = form.querySelector('#saltPassword');
            const passwordSalt = form.querySelector('#pwdEncryptSalt');
            const submitButton = form.querySelector('#login_submit');
            if (username && password && encryptedPassword && passwordSalt && submitButton) {
                return { form, username, password, encryptedPassword, passwordSalt, submitButton };
            }
        }
        return null;
    }

    function isSliderCaptchaPage() {
        if (window.NjuAuthLoginFastPath?.getSnapshot?.()?.sliderDetected) return true;
        const sliderContainer = document.getElementById('sliderCaptchaDiv');
        if (!sliderContainer) return false;
        return Array.from(document.scripts).some(script => /captchaSwitch\s*=\s*["']2["']/.test(script.textContent || ''));
    }

    function setNativeFieldValue(element, value) {
        const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
        if (setter) setter.call(element, value);
        else element.value = value;
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function fillPasswordLoginContext(context, settings) {
        const force = Boolean(settings.nju_force);
        if ((force || !context.username.value.trim()) && settings.nju_user) {
            setNativeFieldValue(context.username, settings.nju_user);
        }
        if ((force || !context.password.value) && settings.nju_pass) {
            context.password.removeAttribute('readonly');
            setNativeFieldValue(context.password, settings.nju_pass);
        }
        return Boolean(context.username.value.trim() && context.password.value);
    }

    async function checkAuthserverNeedsCaptcha(username) {
        const endpoint = new URL(`/authserver/checkNeedCaptcha.htl?username=${encodeURIComponent(username)}`, window.location.origin);
        const request = await fetch(endpoint.href, {
            method: 'GET',
            credentials: 'include',
            headers: { 'X-Requested-With': 'XMLHttpRequest' }
        });
        if (!request.ok) throw new Error(`验证码状态检查失败 (${request.status})`);
        const result = await request.json();
        return Boolean(result?.isNeed);
    }

    async function submitPasswordLoginContext(context) {
        const sliderRuntime = window.NjuAuthSliderCaptcha;
        if (!sliderRuntime?.encryptForPage) throw new Error('滑块认证运行时未加载');
        const encrypted = await sliderRuntime.encryptForPage(context.password.value, context.passwordSalt.value);
        setNativeFieldValue(context.encryptedPassword, encrypted);
        recordAuthSubmitAttempt(context.username.value.trim());
        // 不在表单提交前提前宣告 peerCompleted，避免服务端拒绝或同标签页退出时误触发刷新循环；
        // 真正的认证成功由登录后页面（auth-prewarm-bridge.js）上报 authLoginSucceeded。
        context.password.setAttribute('disabled', 'disabled');
        HTMLFormElement.prototype.submit.call(context.form);
    }

    function openManualSliderFallback(context, reason, meta = {}) {
        window.NjuAuthLoginFastPath?.releaseMultiTabLease?.(false);
        unlockFastShield();
        reportAuthEvent({
            status: 'fallback',
            serviceInfo: meta.serviceInfo,
            durationMs: meta.durationMs ?? 0,
            needsCaptcha: meta.needsCaptcha,
            reason: reason || '转官方滑块手动验证'
        });
        showCaptchaStatus(reason || '安全验证需要手动完成', 'warning', 5200);
        context.password.removeAttribute('disabled');
        context.submitButton.click();
    }

    async function submitAuthenticatedPassword(context, meta = {}) {
        try {
            reportAuthEvent({
                status: 'success',
                serviceInfo: meta.serviceInfo,
                durationMs: meta.durationMs ?? 0,
                needsCaptcha: meta.needsCaptcha,
                reason: meta.needsCaptcha === false ? '免验证自动提交' : '验证通过自动提交'
            });
            await submitPasswordLoginContext(context);
            return true;
        } catch (error) {
            console.warn('NJU 助手：无法提交新版认证表单:', error);
            openManualSliderFallback(context, '自动提交失败，已打开官方滑块', meta);
            return false;
        }
    }

    function createManualLoginAction(settings, context, label = '立即自动登录') {
        if (!settings || !context) return null;
        return {
            label,
            onClick: () => {
                authCommon?.clearLogoutPause?.(global.sessionStorage);
                window.NjuAuthLoginFastPath?.clearAuthSubmitGuard?.();
                try {
                    global.chrome?.runtime?.sendMessage?.({ action: 'clearAuthLogoutPause' })?.catch?.(() => {});
                } catch {}
                void solveSliderAuthentication(settings, context, { bypassGuards: true });
            }
        };
    }

    function pauseForAuthFailure(reason, settings, context, meta = {}) {
        window.NjuAuthLoginFastPath?.releaseMultiTabLease?.(false);
        unlockFastShield();
        reportAuthEvent({
            status: 'blocked',
            serviceInfo: meta.serviceInfo,
            durationMs: meta.durationMs ?? 0,
            reason: reason || '检测到登录失败，已暂停自动提交以防锁号'
        });
        // 保持常驻提示并提供一键手动触发入口（附关闭按钮），避免用户卡在登录页找不到自动登录入口。
        showCaptchaStatus(
            reason || '检测到登录失败，已暂停自动提交以防锁号',
            'error',
            0,
            createManualLoginAction(settings, context, '立即自动登录')
        );
    }

    function showPausedWithManualTrigger(message, settings, context, status, meta = {}) {
        window.NjuAuthLoginFastPath?.releaseMultiTabLease?.(false);
        unlockFastShield();
        reportAuthEvent({
            status,
            serviceInfo: meta.serviceInfo,
            durationMs: meta.durationMs ?? 0,
            reason: message
        });
        showCaptchaStatus(
            message,
            'warning',
            0,
            createManualLoginAction(settings, context, '立即自动登录')
        );
    }

    async function solveSliderAuthentication(settings, context, options = {}) {
        const startedAt = global.performance?.now?.() || Date.now();
        const serviceInfo = settings.serviceInfo || getServiceInfo();
        const hasCredentials = fillPasswordLoginContext(context, settings);
        const username = context.username.value.trim();
        if (!hasCredentials || !username) {
            unlockFastShield();
            showCaptchaStatus('请先在插件中保存账号和密码', 'warning', 4200);
            return;
        }
        if (settings.nju_auto_click === false && !options.bypassGuards) {
            unlockFastShield();
            showCaptchaStatus('账号已填入，自动登录已暂停', 'success', 3600);
            return;
        }

        if (!options.bypassGuards) {
            const serverError = detectAuthServerError();
            if (serverError) {
                pauseForAuthFailure(`检测到登录错误（${serverError}），已暂停自动提交以防锁号`, settings, context, { serviceInfo });
                return;
            }
            if (isAuthLoopBlocked(username)) {
                pauseForAuthFailure('短时间内多次自动登录未成功，已暂停以防锁号，请核对密码', settings, context, { serviceInfo });
                return;
            }
        }

        let needsCaptcha;
        try {
            showCaptchaStatus('正在检查登录状态...', 'loading');
            needsCaptcha = await checkAuthserverNeedsCaptcha(username);
        } catch (error) {
            console.warn('NJU 助手：无法检查新版验证码状态:', error);
            openManualSliderFallback(context, '无法检查安全验证，请使用页面滑块', {
                serviceInfo,
                durationMs: (global.performance?.now?.() || Date.now()) - startedAt
            });
            return;
        }

        if (!needsCaptcha) {
            showCaptchaStatus('无需安全验证，正在登录...', 'success');
            await submitAuthenticatedPassword(context, {
                serviceInfo,
                needsCaptcha: false,
                durationMs: (global.performance?.now?.() || Date.now()) - startedAt
            });
            return;
        }

        const sliderRuntime = window.NjuAuthSliderCaptcha;
        if (!sliderRuntime?.solve) {
            openManualSliderFallback(context, '滑块识别模块未加载，请使用页面滑块', {
                serviceInfo,
                needsCaptcha: true,
                durationMs: (global.performance?.now?.() || Date.now()) - startedAt
            });
            return;
        }

        showCaptchaStatus('正在完成安全验证...', 'loading');
        const result = await sliderRuntime.solve({
            attempts: 3,
            onStatus: state => {
                if (state.phase === 'matching') showCaptchaStatus(`正在定位拼图缺口（${state.attempt}/3）...`, 'loading');
                if (state.phase === 'verifying') showCaptchaStatus(`正在验证安全校验（${state.attempt}/3）...`, 'loading');
            }
        });
        if (!result.ok) {
            console.warn('NJU 助手：滑块自动验证未通过:', result.error);
            openManualSliderFallback(context, '自动安全验证未通过，已打开官方滑块', {
                serviceInfo,
                needsCaptcha: true,
                durationMs: (global.performance?.now?.() || Date.now()) - startedAt
            });
            return;
        }

        console.log(
            `NJU 助手：滑块验证通过，缺口 ${result.match.moveLength}px，`
            + `score ${result.match.confidence.toFixed(3)}，margin ${result.match.margin.toFixed(3)}`
        );
        showCaptchaStatus('安全验证通过，正在登录...', 'success');
        await submitAuthenticatedPassword(context, {
            serviceInfo,
            needsCaptcha: true,
            durationMs: (global.performance?.now?.() || Date.now()) - startedAt
        });
    }

    async function consumeFastAuthLogin(settings, context) {
        const fastPath = window.NjuAuthLoginFastPath;
        if (!fastPath?.getResult || !isSliderCaptchaPage()) return false;

        const snapshot = fastPath.getSnapshot?.();
        const shieldActive = Boolean(fastPath.isShieldActive?.());
        // 快速通道遮罩已处于可见加载态时，不再重复弹出右上角加载胶囊，避免双 UI 打架。
        if (!shieldActive && snapshot?.phase && !['ready', 'failed', 'error', 'not-slider', 'skipped', 'blocked', 'excluded', 'logout-paused', 'cancelled', 'peer-completed'].includes(snapshot.phase)) {
            showCaptchaStatus('正在完成安全验证...', 'loading');
        }

        const outcome = await fastPath.getResult();
        if (!outcome) {
            unlockFastShield();
            return false;
        }
        const meta = {
            serviceInfo: outcome.serviceInfo || settings.serviceInfo || getServiceInfo(),
            durationMs: elapsedFromTimings(outcome.timings),
            needsCaptcha: outcome.needsCaptcha
        };

        if (outcome.kind === 'peer-completed') {
            return true;
        }
        if (outcome.kind === 'user-cancelled' || fastPath.isUserCancelled?.()) {
            showPausedWithManualTrigger('已切换为手动登录', settings, context, 'cancelled', meta);
            return true;
        }
        if (outcome.kind === 'logout-paused') {
            showPausedWithManualTrigger(
                outcome.error || '检测到刚刚退出登录，已暂停自动登录',
                settings,
                context,
                'skipped',
                meta
            );
            return true;
        }
        if (outcome.kind === 'service-excluded') {
            showPausedWithManualTrigger(
                outcome.error || `已按排除规则跳过「${meta.serviceInfo.label}」自动登录`,
                settings,
                context,
                'skipped',
                meta
            );
            return true;
        }
        if (outcome.kind === 'auth-blocked') {
            pauseForAuthFailure(outcome.error || '检测到登录失败，已暂停自动提交以防锁号', settings, context, meta);
            return true;
        }
        if (['ignored', 'skipped', 'not-slider', 'error'].includes(outcome.kind)) {
            unlockFastShield();
            return false;
        }

        const serverError = detectAuthServerError();
        if (serverError) {
            pauseForAuthFailure(`检测到登录错误（${serverError}），已暂停自动提交以防锁号`, settings, context, meta);
            return true;
        }

        const hasCredentials = fillPasswordLoginContext(context, settings);
        if (!hasCredentials || settings.nju_auto_click === false) {
            unlockFastShield();
            return false;
        }
        const currentUsername = context.username.value.trim();
        if (isAuthLoopBlocked(currentUsername)) {
            pauseForAuthFailure('短时间内多次自动登录未成功，已暂停以防锁号，请核对密码', settings, context, meta);
            return true;
        }
        if (outcome.username && currentUsername !== outcome.username) {
            unlockFastShield();
            return false;
        }

        if (outcome.kind === 'no-captcha') {
            if (!fastPath.isShieldActive?.()) showCaptchaStatus('无需安全验证，正在登录...', 'success');
            await submitAuthenticatedPassword(context, { ...meta, needsCaptcha: false });
            return true;
        }

        if (outcome.kind === 'slider') {
            if (!outcome.sliderResult?.ok) {
                console.warn('NJU 助手：快速滑块验证未通过:', outcome.sliderResult?.error);
                openManualSliderFallback(context, '自动安全验证未通过，已打开官方滑块', { ...meta, needsCaptcha: true });
                return true;
            }
            if (!fastPath.isShieldActive?.()) showCaptchaStatus('安全验证通过，正在登录...', 'success');
            await submitAuthenticatedPassword(context, { ...meta, needsCaptcha: true });
            return true;
        }

        unlockFastShield();
        return false;
    }

    async function loadSettingsFast() {
        // 复用 document_start 阶段已解析好的设置与会话密码，减少 1 次 storage.local 与 1 次 SW IPC 往返。
        const fastPath = window.NjuAuthLoginFastPath;
        const immediate = fastPath?.getPreparedSettings?.();
        if (immediate) return immediate;
        const stored = await chrome.storage.local.get([
            'nju_enabled',
            'nju_user',
            'nju_pass',
            'nju_pass_session_only',
            'nju_force',
            'nju_auto_click'
        ]);
        const lateCached = fastPath?.getPreparedSettings?.();
        if (lateCached) return lateCached;
        return {
            ...stored,
            nju_pass: await resolveSettingsPassword(stored),
            serviceInfo: getServiceInfo()
        };
    }

    async function _solveCaptchaImpl(options = {}) {
        const settings = await loadSettingsFast();
        if (settings.nju_enabled === false) {
            unlockFastShield();
            console.log("NJU 助手：当前处于关闭状态。");
            return;
        }

        const passwordLoginContext = findPasswordLoginContext();
        if (!passwordLoginContext || !isSliderCaptchaPage()) {
            unlockFastShield();
            // The old four-character image captcha is no longer supported.
            // The document-start fast path owns the current slider flow; this
            // controller only handles its final form submission and fallback.
            console.log("NJU 助手：当前页面未检测到新版滑块登录表单。");
            return;
        }

        if (!options.bypassFastPath && await consumeFastAuthLogin(settings, passwordLoginContext)) return;
        if (options.bypassGuards) {
            await solveSliderAuthentication(settings, passwordLoginContext, options);
        } else {
            await solveSliderAuthentication(settings, passwordLoginContext);
        }
    }

    global.NjuAuthFormController = Object.freeze({
        detectAuthServerError,
        findPasswordLoginContext,
        consumeFastAuthLogin,
        solveSliderAuthentication,
        solveCaptcha
    });

    // Only the login route owns the current slider-login controller. Post-login
    // authserver pages remain quiet and never start a legacy OCR retry loop.
    if (isAuthserverLoginPage()) {
        // document_idle 时登录表单通常已就绪；document_start 的快速通道负责挑战识别。
        void solveCaptcha();
    }
})(typeof globalThis !== 'undefined' ? globalThis : window);
