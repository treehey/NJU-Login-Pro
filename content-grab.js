// content-grab.js - 南京大学选课系统入口装配、点击验证码登录控制与消息路由。
// 选课监控 DOM 适配、课程雷达 UI 与跨页恢复协调已拆分为 grab-dom-adapter.js / grab-radar-ui.js / grab-recovery-coordinator.js。
console.log('[AutoGrab] 南京大学自动抢课脚本已加载');

const grabLoginShieldModule = globalThis.NjuGrabLoginShield;
const GRAB_LOGIN_SHIELD_STATUS = grabLoginShieldModule?.STATUS || Object.freeze({
  PREPARING: 'preparing',
  LOADING: 'loading',
  SUCCESS: 'success',
  ERROR: 'error'
});
const grabLoginShield = grabLoginShieldModule?.createLoginShield?.({
  documentRef: document,
  isAuthenticatedPage: () => (typeof isGrabAuthenticatedPage === 'function' ? isGrabAuthenticatedPage() : false)
}) || Object.freeze({
  clear() {},
  resolveAutomation() {},
  show() { return false; }
});

// The setting read is asynchronous. Block the official login panel immediately
// so a stray click cannot interfere with automatic captcha input in that gap.
if (document.getElementById('loginDiv') && !document.getElementById('nju-grab-radar-host') && !document.querySelector('.nju-grab-status-panel')) {
  grabLoginShield.show(GRAB_LOGIN_SHIELD_STATUS.PREPARING, '正在准备自动登录…');
}

// ============ 点击式验证码离线采样 ============
// 采样默认关闭。开启后仅旁路记录验证码原图和用户的手动点击，不会阻止、修改或代替页面点击。
const CLICK_CAPTCHA_SAMPLE_COUNT_KEY = 'nju_click_captcha_v1_count';
const CLICK_CAPTCHA_SAMPLE_KEY_PREFIX = 'nju_click_captcha_v1_';
const CLICK_CAPTCHA_SKIPPED_THREE_COUNT_KEY = 'nju_click_captcha_v1_skipped_three_count';
const CLICK_CAPTCHA_SAMPLE_MAX_COUNT = 30;
const CLICK_CAPTCHA_MIN_TARGET_COUNT = 3;
const CLICK_CAPTCHA_MAX_TARGET_COUNT = 4;
const CLICK_CAPTCHA_REFERENCE_WIDTH = 250;
const CLICK_CAPTCHA_REFERENCE_HEIGHT = 120;
const CLICK_CAPTCHA_FOUR_TARGET_RIGHT_BRACKET = [211, 222];
const CLICK_CAPTCHA_TARGET_TEXT_TOP = 101;
const CLICK_CAPTCHA_TARGET_TEXT_BOTTOM = 119;
const CLICK_CAPTCHA_REFRESH_SETTLE_MS = 450;
const CLICK_CAPTCHA_REFRESH_TIMEOUT_MS = 4000;
const CLICK_CAPTCHA_REQUIRED_TARGET_COUNT = 4;
const CLICK_CAPTCHA_MAX_TARGET_REFRESH_ATTEMPTS = 5;
const CLICK_CAPTCHA_SOLVER_ENABLED_KEY = 'nju_click_captcha_solver_enabled';
const CLICK_CAPTCHA_AUTO_CLICK_KEY = 'nju_click_captcha_auto_click';
const CLICK_CAPTCHA_AUTO_MARGIN = 0.4;
const CLICK_CAPTCHA_MAX_BACKGROUND_RESIDUAL = 12;
const CLICK_CAPTCHA_MAX_LOW_CONFIDENCE_REFRESH_ATTEMPTS = 5;
const CLICK_CAPTCHA_SOLVER_POLL_MS = 650;
const CLICK_CAPTCHA_LOGIN_SUBMIT_DELAY_MS = 180;

const clickCaptchaSolver = {
  enabled: false,
  autoClick: false,
  running: false,
  target: null,
  fingerprint: '',
  attemptedTarget: null,
  attemptedFingerprint: '',
  submittedTarget: null,
  submittedFingerprint: '',
  autoClickToken: 0,
  lowConfidenceRefreshes: 0,
  result: null,
  loginStatus: '未检测登录表单',
  status: '未启用',
  monitor: null,
  suspendedForAuthenticatedPage: false
};

const clickCaptchaWorker = {
  worker: null,
  ready: null,
  requestId: 0,
  requests: new Map()
};

const clickCaptchaCapture = {
  enabled: false,
  target: null,
  current: null,
  saving: false,
  refreshing: false,
  skippedThreeTargetCount: 0,
  expectedClicks: CLICK_CAPTCHA_MAX_TARGET_COUNT,
  status: '未启动'
};

function isVisibleCaptureElement(element) {
  const rect = element.getBoundingClientRect();
  const style = window.getComputedStyle(element);
  return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
}

function describeCaptureElement(element) {
  const rect = element.getBoundingClientRect();
  const hint = [element.id, element.className, element.getAttribute('alt'), element.getAttribute('title')]
    .filter(Boolean)
    .join(' ')
    .slice(0, 160);
  return {
    tagName: element.tagName.toLowerCase(),
    hint,
    displayedWidth: Math.round(rect.width),
    displayedHeight: Math.round(rect.height)
  };
}

function findClickCaptchaElement() {
  const candidates = Array.from(document.querySelectorAll('img, canvas'))
    .filter(isVisibleCaptureElement)
    .map(element => {
      const rect = element.getBoundingClientRect();
      const hint = [element.id, element.className, element.getAttribute('alt'), element.getAttribute('title')]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      const ratio = rect.width / rect.height;
      const captchaHint = /(captcha|verify|valid|code|yzm|验证码|校验)/.test(hint);
      const sizeMatch = rect.width >= 120 && rect.width <= 520 && rect.height >= 50 && rect.height <= 260;
      const ratioMatch = ratio >= 1.2 && ratio <= 4.5;
      const score = (captchaHint ? 1000 : 0) + (sizeMatch ? 120 : 0) + (ratioMatch ? 80 : 0) - Math.abs(ratio - 2) * 12;
      return { element, score, sizeMatch, ratioMatch };
    })
    .filter(item => item.sizeMatch && item.ratioMatch)
    .sort((a, b) => b.score - a.score);

  return candidates[0]?.element || null;
}

function isReadyClickCaptchaElement(element) {
  if (!element || !isVisibleCaptureElement(element)) return false;
  if (element instanceof HTMLImageElement) return element.naturalWidth > 0 && element.naturalHeight > 0;
  if (element instanceof HTMLCanvasElement) return element.width > 0 && element.height > 0;
  return false;
}

function getClickCaptchaFingerprint(element) {
  if (element instanceof HTMLImageElement) {
    return `image:${element.currentSrc || element.src || ''}`;
  }
  if (element instanceof HTMLCanvasElement) {
    try {
      const context = element.getContext('2d', { willReadFrequently: true });
      const { data } = context.getImageData(0, 0, element.width, element.height);
      const stride = Math.max(4, Math.floor(Math.sqrt((element.width * element.height) / 720)));
      let hash = 2166136261;
      for (let y = 0; y < element.height; y += stride) {
        for (let x = 0; x < element.width; x += stride) {
          const offset = (y * element.width + x) * 4;
          hash ^= data[offset];
          hash = Math.imul(hash, 16777619);
          hash ^= data[offset + 1];
          hash = Math.imul(hash, 16777619);
          hash ^= data[offset + 2];
          hash = Math.imul(hash, 16777619);
        }
      }
      return `canvas:${element.width}x${element.height}:${hash >>> 0}`;
    } catch {
      return `canvas:${element.width}x${element.height}`;
    }
  }
  return '';
}

function findClickCaptchaRefreshControl(target) {
  const verifyRefresh = document.querySelector('.verify-refresh');
  if (verifyRefresh && isVisibleCaptureElement(verifyRefresh)) {
    return verifyRefresh;
  }

  const targetRect = target.getBoundingClientRect();
  const controls = Array.from(document.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"]'))
    .filter(isVisibleCaptureElement)
    .map(element => {
      const text = [element.textContent, element.getAttribute('title'), element.getAttribute('aria-label'), element.className, element.id]
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!/(刷新|换一张|看不清|reload|refresh)/i.test(text)) return null;

      const rect = element.getBoundingClientRect();
      const distance = Math.hypot(rect.left - targetRect.left, rect.top - targetRect.top);
      return { element, distance };
    })
    .filter(Boolean)
    .sort((a, b) => a.distance - b.distance);

  return controls[0]?.element || null;
}

async function waitForRefreshedClickCaptcha(previousTarget, previousFingerprint, timeoutMs = CLICK_CAPTCHA_REFRESH_TIMEOUT_MS) {
  const started = performance.now();
  while (performance.now() - started < timeoutMs) {
    const candidate = findClickCaptchaElement();
    const fingerprint = getClickCaptchaFingerprint(candidate);
    if (candidate && isReadyClickCaptchaElement(candidate) && (candidate !== previousTarget || fingerprint !== previousFingerprint)) {
      // CVVerifyCode briefly clears and redraws the same canvas. Require the new frame to settle before rearming capture.
      await sleep(260);
      const settledCandidate = findClickCaptchaElement();
      if (settledCandidate && isReadyClickCaptchaElement(settledCandidate) && getClickCaptchaFingerprint(settledCandidate) === getClickCaptchaFingerprint(candidate)) {
        return settledCandidate;
      }
    }
    await sleep(80);
  }
  return null;
}

async function requestFreshClickCaptcha(previousTarget) {
  const previousFingerprint = getClickCaptchaFingerprint(previousTarget);
  const refreshControl = previousTarget ? findClickCaptchaRefreshControl(previousTarget) : null;
  if (refreshControl) {
    refreshControl.click();
  } else if (previousTarget instanceof HTMLImageElement) {
    const refreshUrl = new URL(previousTarget.currentSrc || previousTarget.src, location.href);
    refreshUrl.searchParams.set('_njuCaptureRefresh', String(Date.now()));
    previousTarget.src = refreshUrl.toString();
  } else {
    throw new Error('未找到页面刷新控件，且验证码不是图片元素');
  }

  const refreshedTarget = await waitForRefreshedClickCaptcha(previousTarget, previousFingerprint);
  if (!refreshedTarget) {
    throw new Error('等待新验证码超时');
  }

  return refreshedTarget;
}

function isVisibleFormControl(element) {
  return element instanceof HTMLElement
    && !element.disabled
    && isVisibleCaptureElement(element);
}

function getControlHint(element) {
  return [
    element.id,
    element.name,
    element.className,
    element.getAttribute('placeholder'),
    element.getAttribute('aria-label'),
    element.getAttribute('autocomplete'),
    element.getAttribute('type')
  ].filter(Boolean).join(' ').toLowerCase();
}

function getElementDistance(first, second) {
  const a = first.getBoundingClientRect();
  const b = second.getBoundingClientRect();
  return Math.hypot((a.left + a.width / 2) - (b.left + b.width / 2), (a.top + a.height / 2) - (b.top + b.height / 2));
}

function getLoginScopes(target) {
  const scopes = [];
  const form = target.closest('form');
  if (form) scopes.push(form);

  let ancestor = target.parentElement;
  for (let depth = 0; ancestor && depth < 5; depth += 1, ancestor = ancestor.parentElement) {
    if (!scopes.includes(ancestor)) scopes.push(ancestor);
  }
  return scopes;
}

function findLoginSubmitControl(scope, target) {
  const controls = Array.from(scope.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]'))
    .filter(isVisibleFormControl)
    .map(element => {
      const label = [element.textContent, element.value, element.getAttribute('title'), element.getAttribute('aria-label'), element.id, element.className]
        .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      if (/(verify-refresh|captcha-refresh|刷新|换一张|看不清|reload|refresh|重置|reset)/i.test(label)) return null;
      const loginMatch = /(登录|login|sign\s*in|提交|submit|确认)/i.test(label);
      const typeMatch = element.matches('input[type="submit"]') || element.getAttribute('type') === 'submit';
      if (!loginMatch && !typeMatch) return null;
      return {
        element,
        score: (loginMatch ? 1000 : 0) + (typeMatch ? 120 : 0) - getElementDistance(element, target)
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);
  return controls[0]?.element || null;
}

function findClickCaptchaLoginContext(target) {
  // The current selection portal has stable login IDs. Prefer this exact
  // container so a later in-page captcha cannot be mistaken for login.
  const loginContainer = document.getElementById('loginDiv');
  const portalCaptcha = document.getElementById('vcodeImg');
  const portalUsername = document.getElementById('loginName');
  const portalPassword = document.getElementById('loginPwd');
  const portalSubmit = document.getElementById('studentLoginBtn');
  if (target === portalCaptcha
    && loginContainer
    && portalUsername
    && portalPassword
    && portalSubmit
    && isVisibleCaptureElement(loginContainer)
    && isVisibleFormControl(portalUsername)
    && isVisibleFormControl(portalPassword)
    && isVisibleFormControl(portalSubmit)) {
    return {
      scope: loginContainer,
      form: null,
      usernameInput: portalUsername,
      passwordInput: portalPassword,
      submitButton: portalSubmit,
      score: Number.POSITIVE_INFINITY
    };
  }

  const contexts = getLoginScopes(target)
    .map(scope => {
      const passwordInput = Array.from(scope.querySelectorAll('input[type="password"]'))
        .filter(isVisibleFormControl)
        .sort((a, b) => getElementDistance(a, target) - getElementDistance(b, target))[0];
      if (!passwordInput) return null;

      const usernameInput = Array.from(scope.querySelectorAll('input'))
        .filter(isVisibleFormControl)
        .filter(input => input !== passwordInput && !/captcha|verify|valid|code|yzm|验证码|校验/.test(getControlHint(input)))
        .filter(input => /^(text|email|tel|number)?$/i.test(input.type || 'text'))
        .map(input => ({
          input,
          score: (/(user|account|student|username|login|xh|学号|账号)/.test(getControlHint(input)) ? 1000 : 0)
            - getElementDistance(input, passwordInput)
        }))
        .sort((a, b) => b.score - a.score)[0]?.input;
      if (!usernameInput) return null;

      const submitButton = findLoginSubmitControl(scope, target);
      const form = scope instanceof HTMLFormElement ? scope : (passwordInput.closest('form') || usernameInput.closest('form'));
      if (!submitButton && !form) return null;
      return {
        scope,
        form,
        usernameInput,
        passwordInput,
        submitButton,
        score: (scope instanceof HTMLFormElement ? 2000 : 0) + (submitButton ? 500 : 0)
          - getElementDistance(passwordInput, target)
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);
  return contexts[0] || null;
}

function setNativeInputValue(input, value) {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  if (descriptor?.set) descriptor.set.call(input, value);
  else input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

async function resolveStoredLoginPassword(settings) {
  if (settings?.nju_pass) return String(settings.nju_pass);
  if (settings?.nju_pass_session_only !== true || !chrome.runtime?.sendMessage) return '';
  try {
    const response = await chrome.runtime.sendMessage({ action: 'getSessionCredentials' });
    return response?.ok && response.password ? String(response.password) : '';
  } catch {
    return '';
  }
}

async function prepareClickCaptchaLogin(target) {
  const rawSettings = await storageGet(['nju_user', 'nju_pass', 'nju_force']);
  const sessionPref = rawSettings.nju_pass ? {} : await storageGet(['nju_pass_session_only']);
  const settings = {
    ...rawSettings,
    ...sessionPref,
    nju_pass: await resolveStoredLoginPassword({ ...rawSettings, ...sessionPref })
  };

  const context = findClickCaptchaLoginContext(target);
  if (!context) {
    clickCaptchaSolver.loginStatus = '未在验证码附近找到登录表单';
    return null;
  }

  const shouldFill = settings.nju_force || (!context.usernameInput.value && !context.passwordInput.value);
  if (shouldFill && settings.nju_user && settings.nju_pass) {
    setNativeInputValue(context.usernameInput, settings.nju_user);
    setNativeInputValue(context.passwordInput, settings.nju_pass);
  }

  if (!context.usernameInput.value || !context.passwordInput.value) {
    clickCaptchaSolver.loginStatus = '登录表单已找到，但账号或密码未配置';
    return null;
  }

  clickCaptchaSolver.loginStatus = context.submitButton
    ? '登录表单已就绪'
    : '登录表单已就绪，将通过表单提交';
  return context;
}

async function submitClickCaptchaLogin(target, fingerprint, context, autoClickToken) {
  if (isGrabAuthenticatedPage()) return false;
  if (!context || !clickCaptchaSolver.enabled || !clickCaptchaSolver.autoClick
    || clickCaptchaSolver.autoClickToken !== autoClickToken) {
    return false;
  }
  if (clickCaptchaSolver.submittedTarget === target && clickCaptchaSolver.submittedFingerprint === fingerprint) {
    clickCaptchaSolver.loginStatus = '当前验证码已提交过登录';
    return false;
  }
  if (!document.contains(target) || getClickCaptchaFingerprint(target) !== fingerprint) {
    clickCaptchaSolver.loginStatus = '验证码已更新，跳过重复提交';
    return false;
  }

  await sleep(CLICK_CAPTCHA_LOGIN_SUBMIT_DELAY_MS);
  if (isGrabAuthenticatedPage()) {
    clickCaptchaSolver.loginStatus = '已进入选课系统，跳过旧登录表单';
    return false;
  }
  if (!document.contains(target) || getClickCaptchaFingerprint(target) !== fingerprint) {
    clickCaptchaSolver.loginStatus = '验证码已验证，页面正在跳转';
    return false;
  }

  clickCaptchaSolver.status = '验证码已点击，正在提交登录';
  notifyClickCaptchaSolverUpdate();
  if (context.submitButton && isVisibleFormControl(context.submitButton)) {
    context.submitButton.click();
  } else if (context.form) {
    if (typeof context.form.requestSubmit === 'function') context.form.requestSubmit();
    else context.form.submit();
  } else {
    clickCaptchaSolver.loginStatus = '登录按钮已不可用，未提交';
    return false;
  }
  clickCaptchaSolver.submittedTarget = target;
  clickCaptchaSolver.submittedFingerprint = fingerprint;
  clickCaptchaSolver.loginStatus = '登录已提交';
  // The portal switches to the user card asynchronously without a full page
  // navigation. The prior captcha canvas can therefore remain in the DOM.
  clearClickCaptchaSolverOverlay();
  return true;
}

async function recordSkippedThreeTargetCaptcha() {
  try {
    const data = await storageGet([CLICK_CAPTCHA_SKIPPED_THREE_COUNT_KEY]);
    const count = Number(data[CLICK_CAPTCHA_SKIPPED_THREE_COUNT_KEY] || 0) + 1;
    await storageSet({ [CLICK_CAPTCHA_SKIPPED_THREE_COUNT_KEY]: count });
    clickCaptchaCapture.skippedThreeTargetCount = count;
  } catch {
    // Telemetry must never prevent the refresh policy from running.
    clickCaptchaCapture.skippedThreeTargetCount += 1;
  }
}

async function ensureFourTargetClickCaptcha(target) {
  let currentTarget = target;
  let refreshCount = 0;

  while (inferClickCaptchaTargetCount(currentTarget) !== CLICK_CAPTCHA_REQUIRED_TARGET_COUNT) {
    if (refreshCount >= CLICK_CAPTCHA_MAX_TARGET_REFRESH_ATTEMPTS) {
      throw new Error(`连续 ${CLICK_CAPTCHA_MAX_TARGET_REFRESH_ATTEMPTS} 次仍为三字验证码`);
    }

    refreshCount += 1;
    await recordSkippedThreeTargetCaptcha();
    clickCaptchaCapture.enabled = false;
    clickCaptchaCapture.current = null;
    clickCaptchaCapture.target = currentTarget;
    clickCaptchaCapture.refreshing = true;
    clickCaptchaCapture.status = `检测到三字验证码，正在刷新为四字（${refreshCount}/${CLICK_CAPTCHA_MAX_TARGET_REFRESH_ATTEMPTS}）`;
    renderClickCaptchaOverlay();
    notifyClickCaptchaCaptureUpdate();
    currentTarget = await requestFreshClickCaptcha(currentTarget);
  }

  return { target: currentTarget, refreshCount };
}

async function refreshClickCaptchaAndResume(sampleId) {
  const previousTarget = clickCaptchaCapture.target;
  const previousFingerprint = getClickCaptchaFingerprint(previousTarget);

  // Some pages refresh automatically after the final valid click. Prefer that result and avoid an unnecessary extra request.
  let refreshedTarget = await waitForRefreshedClickCaptcha(
    previousTarget,
    previousFingerprint,
    CLICK_CAPTCHA_REFRESH_SETTLE_MS
  );
  const pageRefreshed = Boolean(refreshedTarget);
  if (!refreshedTarget) {
    refreshedTarget = await requestFreshClickCaptcha(previousTarget);
  }

  const prepared = await ensureFourTargetClickCaptcha(refreshedTarget);

  clickCaptchaCapture.target = prepared.target;
  clickCaptchaCapture.expectedClicks = CLICK_CAPTCHA_REQUIRED_TARGET_COUNT;
  clickCaptchaCapture.enabled = true;
  clickCaptchaCapture.refreshing = false;
  clickCaptchaCapture.status = prepared.refreshCount
    ? `样本 ${sampleId} 已保存，已跳过三字验证码并继续采样`
    : pageRefreshed
      ? `样本 ${sampleId} 已保存，已检测到新验证码并继续采样`
      : `样本 ${sampleId} 已保存，新验证码已就绪，继续采样`;
  renderClickCaptchaOverlay();
  notifyClickCaptchaCaptureUpdate('clickCaptchaSampleSaved');
}

function getClickCaptchaOverlay() {
  let overlay = document.getElementById('nju-click-captcha-capture-overlay');
  if (overlay) return overlay;

  overlay = document.createElement('div');
  overlay.id = 'nju-click-captcha-capture-overlay';
  overlay.style.cssText = [
    'position:fixed',
    'z-index:2147483647',
    'display:none',
    'pointer-events:none',
    'border:2px dashed #634798',
    'border-radius:5px',
    'box-shadow:0 0 0 3px rgba(99,71,152,.16)'
  ].join(';');

  const label = document.createElement('div');
  label.dataset.njuCaptureLabel = 'true';
  label.style.cssText = 'position:absolute;left:0;top:-27px;padding:4px 7px;border-radius:5px;background:#634798;color:#fff;font:700 12px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;white-space:nowrap;box-shadow:0 2px 8px rgba(36,28,55,.24)';
  overlay.appendChild(label);
  document.body.appendChild(overlay);
  return overlay;
}

function renderClickCaptchaOverlay() {
  const overlay = getClickCaptchaOverlay();
  const target = clickCaptchaCapture.target;
  if (!clickCaptchaCapture.enabled || !target || !document.contains(target) || !isVisibleCaptureElement(target)) {
    overlay.style.display = 'none';
    return;
  }

  const rect = target.getBoundingClientRect();
  overlay.style.display = 'block';
  overlay.style.left = `${Math.round(rect.left - 2)}px`;
  overlay.style.top = `${Math.round(rect.top - 2)}px`;
  overlay.style.width = `${Math.round(rect.width + 4)}px`;
  overlay.style.height = `${Math.round(rect.height + 4)}px`;
  const count = clickCaptchaCapture.current?.clicks.length || 0;
  const expected = clickCaptchaCapture.current?.expectedClicks || clickCaptchaCapture.expectedClicks;
  overlay.querySelector('[data-nju-capture-label]').textContent = `采样中：请手动点击（${count}/${expected}）`;
}

function inferClickCaptchaTargetCountFromCanvas(canvas) {
  const context = canvas.getContext('2d', { willReadFrequently: true });
  const xScale = canvas.width / CLICK_CAPTCHA_REFERENCE_WIDTH;
  const yScale = canvas.height / CLICK_CAPTCHA_REFERENCE_HEIGHT;
  const left = Math.floor(CLICK_CAPTCHA_FOUR_TARGET_RIGHT_BRACKET[0] * xScale);
  const right = Math.ceil(CLICK_CAPTCHA_FOUR_TARGET_RIGHT_BRACKET[1] * xScale);
  const top = Math.floor(CLICK_CAPTCHA_TARGET_TEXT_TOP * yScale);
  const bottom = Math.ceil(CLICK_CAPTCHA_TARGET_TEXT_BOTTOM * yScale);
  const pixels = context.getImageData(left, top, Math.max(1, right - left), Math.max(1, bottom - top)).data;
  let brightPixels = 0;
  for (let index = 0; index < pixels.length; index += 4) {
    if (pixels[index] + pixels[index + 1] + pixels[index + 2] >= 480) brightPixels += 1;
  }

  // The closing bracket sits at x≈213 for four targets and moves left for three.
  // Counting glyph slots is unreliable because that moved bracket overlaps slot four.
  return brightPixels >= 32 ? CLICK_CAPTCHA_MAX_TARGET_COUNT : CLICK_CAPTCHA_MIN_TARGET_COUNT;
}

function inferClickCaptchaTargetCount(element) {
  try {
    return inferClickCaptchaTargetCountFromCanvas(getClickCaptchaFrame(element).canvas);
  } catch {
    return CLICK_CAPTCHA_MAX_TARGET_COUNT;
  }
}

function getClickCaptchaFrame(element) {
  const sourceCanvas = document.createElement('canvas');
  let width = 0;
  let height = 0;

  if (element instanceof HTMLCanvasElement) {
    width = element.width;
    height = element.height;
  } else if (element instanceof HTMLImageElement) {
    width = element.naturalWidth;
    height = element.naturalHeight;
  }

  if (!width || !height) {
    throw new Error('验证码图片尚未加载完成');
  }

  sourceCanvas.width = width;
  sourceCanvas.height = height;
  const context = sourceCanvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(element, 0, 0, width, height);
  return {
    canvas: sourceCanvas,
    context,
    width,
    height,
    imageData: context.getImageData(0, 0, width, height)
  };
}

function getClickCaptchaSource(element) {
  const frame = getClickCaptchaFrame(element);
  const sourceUrl = element instanceof HTMLImageElement ? (element.currentSrc || element.src || '') : '';
  return {
    dataUrl: frame.canvas.toDataURL('image/png'),
    width: frame.width,
    height: frame.height,
    targetCount: inferClickCaptchaTargetCountFromCanvas(frame.canvas),
    sourcePath: sourceUrl ? new URL(sourceUrl, location.href).pathname : '',
    element: describeCaptureElement(element)
  };
}

function storageGet(keys) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(keys, result => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(result);
    });
  });
}

function storageSet(values) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set(values, () => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve();
    });
  });
}

function storageRemove(keys) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.remove(keys, () => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve();
    });
  });
}

function getClickCaptchaSolverOverlay() {
  let overlay = document.getElementById('nju-click-captcha-solver-overlay');
  if (overlay) return overlay;

  overlay = document.createElement('div');
  overlay.id = 'nju-click-captcha-solver-overlay';
  overlay.style.cssText = [
    'position:fixed',
    'z-index:2147483646',
    'display:none',
    'pointer-events:none',
    'border:2px solid rgba(37,99,235,.72)',
    'border-radius:5px',
    'box-shadow:0 0 0 3px rgba(37,99,235,.12)'
  ].join(';');

  const label = document.createElement('div');
  label.dataset.njuSolverLabel = 'true';
  label.style.cssText = 'position:absolute;left:0;top:-27px;padding:4px 7px;border-radius:5px;background:#2563eb;color:#fff;font:700 12px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;white-space:nowrap;box-shadow:0 2px 8px rgba(20,49,109,.22)';
  overlay.appendChild(label);
  document.body.appendChild(overlay);
  return overlay;
}

function renderClickCaptchaSolverOverlay() {
  const overlay = getClickCaptchaSolverOverlay();
  const target = clickCaptchaSolver.target;
  const result = clickCaptchaSolver.result;
  if (!target || !result || !document.contains(target) || !isVisibleCaptureElement(target)) {
    overlay.style.display = 'none';
    return;
  }

  const rect = target.getBoundingClientRect();
  overlay.style.display = 'block';
  overlay.style.left = `${Math.round(rect.left - 2)}px`;
  overlay.style.top = `${Math.round(rect.top - 2)}px`;
  overlay.style.width = `${Math.round(rect.width + 4)}px`;
  overlay.style.height = `${Math.round(rect.height + 4)}px`;
  overlay.querySelector('[data-nju-solver-label]').textContent = clickCaptchaSolver.status;
  overlay.querySelectorAll('[data-nju-solver-point], [data-nju-solver-box]').forEach(node => node.remove());

  result.points.forEach((point, index) => {
    const markerSize = 18;
    const box = point.box || {
      left: point.x - 8,
      top: point.y - 8,
      right: point.x + 8,
      bottom: point.y + 8
    };
    const scaleX = rect.width / result.referenceWidth;
    const scaleY = rect.height / result.referenceHeight;
    const glyphLeft = 2 + (box.left * scaleX);
    const glyphTop = 2 + (box.top * scaleY);
    const glyphRight = 2 + (box.right * scaleX);
    const glyphBottom = 2 + (box.bottom * scaleY);
    const maxMarkerLeft = Math.max(2, rect.width + 2 - markerSize);
    const maxMarkerTop = Math.max(2, rect.height + 2 - markerSize);
    const markerLeft = Math.max(2, Math.min(maxMarkerLeft, glyphRight + 2));
    const markerTop = Math.max(2, Math.min(maxMarkerTop, glyphTop - markerSize - 2));

    const highlight = document.createElement('div');
    highlight.dataset.njuSolverBox = 'true';
    highlight.style.cssText = [
      'position:absolute',
      `left:${Math.round(glyphLeft - 1)}px`,
      `top:${Math.round(glyphTop - 1)}px`,
      `width:${Math.max(2, Math.round(glyphRight - glyphLeft + 2))}px`,
      `height:${Math.max(2, Math.round(glyphBottom - glyphTop + 2))}px`,
      'box-sizing:border-box',
      'border:1px solid rgba(37,99,235,.82)',
      'border-radius:3px',
      'background:rgba(37,99,235,.035)'
    ].join(';');
    overlay.appendChild(highlight);

    const marker = document.createElement('div');
    marker.dataset.njuSolverPoint = 'true';
    marker.textContent = String(index + 1);
    marker.style.cssText = [
      'position:absolute',
      `left:${Math.round(markerLeft)}px`,
      `top:${Math.round(markerTop)}px`,
      `width:${markerSize}px`,
      `height:${markerSize}px`,
      'display:flex',
      'align-items:center',
      'justify-content:center',
      'border-radius:50%',
      'color:#fff',
      'background:#1d4ed8',
      'border:1px solid #fff',
      'box-shadow:0 1px 5px rgba(20,49,109,.32)',
      'font:800 11px/1 system-ui,-apple-system,"Segoe UI",sans-serif'
    ].join(';');
    overlay.appendChild(marker);
  });
}

function clearClickCaptchaSolverOverlay() {
  clickCaptchaSolver.result = null;
  renderClickCaptchaSolverOverlay();
}

function getClickCaptchaSolverState() {
  const result = clickCaptchaSolver.result;
  const backgroundCompatible = Boolean(result
    && result.backgroundResidual <= CLICK_CAPTCHA_MAX_BACKGROUND_RESIDUAL);
  return {
    enabled: clickCaptchaSolver.enabled,
    autoClick: clickCaptchaSolver.autoClick,
    loginStatus: clickCaptchaSolver.loginStatus,
    running: clickCaptchaSolver.running,
    lowConfidenceRefreshes: clickCaptchaSolver.lowConfidenceRefreshes,
    ready: Boolean(clickCaptchaSolver.target && document.contains(clickCaptchaSolver.target)),
    status: clickCaptchaSolver.status,
    confidenceMargin: result?.margin ?? null,
    backgroundResidual: result?.backgroundResidual ?? null,
    backgroundCompatible,
    headAgreement: result?.headAgreement ?? null,
    autoEligible: isClickCaptchaAutoEligible(result),
    order: result?.order || null,
    elapsedMs: result?.elapsedMs ?? null,
    modelVersion: result?.modelVersion || null
  };
}

function getClickCaptchaManualStatus() {
  const target = findClickCaptchaElement();
  const loginContext = target && findClickCaptchaLoginContext(target);
  const ready = Boolean(loginContext && isReadyClickCaptchaElement(target));
  return {
    ok: true,
    mode: ready ? 'click-mark' : 'none',
    ready,
    state: getClickCaptchaSolverState()
  };
}

function isClickCaptchaAutoEligible(result) {
  return Boolean(result
    && result.margin >= CLICK_CAPTCHA_AUTO_MARGIN
    && result.backgroundResidual <= CLICK_CAPTCHA_MAX_BACKGROUND_RESIDUAL);
}

function notifyClickCaptchaSolverUpdate() {
  try {
    chrome.runtime.sendMessage({ action: 'clickCaptchaSolverUpdate', state: getClickCaptchaSolverState() });
  } catch {
    // The popup is optional; solving must continue while it is closed.
  }
}

function rejectClickCaptchaWorkerRequests(error) {
  for (const request of clickCaptchaWorker.requests.values()) {
    clearTimeout(request.timer);
    request.reject(error);
  }
  clickCaptchaWorker.requests.clear();
}

function resetClickCaptchaWorker(error) {
  const worker = clickCaptchaWorker.worker;
  clickCaptchaWorker.ready = null;
  clickCaptchaWorker.worker = null;
  if (worker) worker.terminate();
  rejectClickCaptchaWorkerRequests(error);
}

function createClickCaptchaWorker() {
  // A content script's dedicated Worker is created under the page's origin.
  // Bootstrapping from a Blob keeps that initial URL same-origin, then imports
  // the explicitly declared web-accessible extension module with CORS enabled.
  const workerModuleUrl = chrome.runtime.getURL('click-captcha-worker.js');
  const bootstrap = new Blob([
    `import ${JSON.stringify(workerModuleUrl)};`
  ], { type: 'text/javascript' });
  const bootstrapUrl = URL.createObjectURL(bootstrap);
  try {
    return new Worker(bootstrapUrl, { type: 'module' });
  } finally {
    URL.revokeObjectURL(bootstrapUrl);
  }
}

function getClickCaptchaWorker() {
  if (clickCaptchaWorker.ready) return clickCaptchaWorker.ready;

  clickCaptchaWorker.ready = new Promise((resolve, reject) => {
    const worker = createClickCaptchaWorker();
    clickCaptchaWorker.worker = worker;
    worker.onmessage = event => {
      const message = event.data || {};
      if (message.type === 'ready') {
        resolve(worker);
        return;
      }
      if (message.type === 'solved' || message.type === 'error') {
        if (message.type === 'error' && !message.requestId) {
          const error = new Error(message.error || '点击验证码模型初始化失败');
          resetClickCaptchaWorker(error);
          reject(error);
          return;
        }
        const request = clickCaptchaWorker.requests.get(message.requestId);
        if (!request) return;
        clickCaptchaWorker.requests.delete(message.requestId);
        clearTimeout(request.timer);
        if (message.type === 'solved') request.resolve(message.result);
        else request.reject(new Error(message.error || '点击验证码模型执行失败'));
      }
    };
    worker.onerror = event => {
      const error = new Error(event.message || '点击验证码 Worker 启动失败');
      resetClickCaptchaWorker(error);
      reject(error);
    };
    worker.postMessage({
      type: 'init',
      modelUrl: chrome.runtime.getURL('assets/click-captcha-model.onnx'),
      backgroundUrl: chrome.runtime.getURL('assets/click-captcha-background.png'),
      wasmBaseUrl: chrome.runtime.getURL('vendor/onnxruntime/')
    });
  });
  return clickCaptchaWorker.ready;
}

async function solveClickCaptchaFrame(frame, targetCount) {
  const worker = await getClickCaptchaWorker();
  const requestId = ++clickCaptchaWorker.requestId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (clickCaptchaWorker.requests.delete(requestId)) {
        reject(new Error('点击验证码识别超时'));
      }
    }, 6000);
    clickCaptchaWorker.requests.set(requestId, { resolve, reject, timer });
    worker.postMessage({
      type: 'solve',
      requestId,
      width: frame.width,
      height: frame.height,
      targetCount,
      pixels: frame.imageData.data.buffer
    }, [frame.imageData.data.buffer]);
  });
}

async function prepareFourTargetClickCaptchaForSolver(target) {
  let current = target;
  for (let attempts = 0; attempts < CLICK_CAPTCHA_MAX_TARGET_REFRESH_ATTEMPTS; attempts += 1) {
    if (inferClickCaptchaTargetCount(current) === CLICK_CAPTCHA_REQUIRED_TARGET_COUNT) return current;
    clickCaptchaSolver.status = `检测到三字验证码，正在刷新（${attempts + 1}/${CLICK_CAPTCHA_MAX_TARGET_REFRESH_ATTEMPTS}）`;
    notifyClickCaptchaSolverUpdate();
    current = await requestFreshClickCaptcha(current);
  }
  throw new Error('连续刷新后仍未获得四字验证码');
}

function dispatchClickCaptchaPointer(target, clientX, clientY, type) {
  const common = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    clientX,
    clientY,
    button: 0,
    buttons: type === 'pointerdown' || type === 'mousedown' ? 1 : 0
  };
  if (type.startsWith('pointer') && window.PointerEvent) {
    target.dispatchEvent(new PointerEvent(type, { ...common, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
  } else {
    target.dispatchEvent(new MouseEvent(type, common));
  }
}

function createClickCaptchaAutoClickCancelledError() {
  const error = new Error('自动点击已取消');
  error.code = 'AUTO_CLICK_CANCELLED';
  return error;
}

function createClickCaptchaAuthenticatedPageError() {
  const error = new Error('已进入选课系统');
  error.code = 'AUTHENTICATED_PAGE_REACHED';
  return error;
}

async function dispatchClickCaptchaPoints(target, result, autoClickToken) {
  const fingerprint = getClickCaptchaFingerprint(target);
  for (const point of result.points) {
    if (isGrabAuthenticatedPage()) {
      throw createClickCaptchaAuthenticatedPageError();
    }
    if (!clickCaptchaSolver.enabled
      || !clickCaptchaSolver.autoClick
      || clickCaptchaSolver.autoClickToken !== autoClickToken) {
      throw createClickCaptchaAutoClickCancelledError();
    }
    if (!document.contains(target) || getClickCaptchaFingerprint(target) !== fingerprint) {
      throw new Error('验证码在点击过程中已刷新');
    }
    const rect = target.getBoundingClientRect();
    const clientX = rect.left + ((point.x / result.referenceWidth) * rect.width);
    const clientY = rect.top + ((point.y / result.referenceHeight) * rect.height);
    dispatchClickCaptchaPointer(target, clientX, clientY, 'pointerdown');
    dispatchClickCaptchaPointer(target, clientX, clientY, 'mousedown');
    dispatchClickCaptchaPointer(target, clientX, clientY, 'pointerup');
    dispatchClickCaptchaPointer(target, clientX, clientY, 'mouseup');
    dispatchClickCaptchaPointer(target, clientX, clientY, 'click');
    await sleep(80);
  }
}

function suspendClickCaptchaSolverOnAuthenticatedPage() {
  if (!isGrabAuthenticatedPage()) {
    if (clickCaptchaSolver.suspendedForAuthenticatedPage) {
      clickCaptchaSolver.suspendedForAuthenticatedPage = false;
      clickCaptchaSolver.target = null;
      clickCaptchaSolver.fingerprint = '';
      clickCaptchaSolver.attemptedTarget = null;
      clickCaptchaSolver.attemptedFingerprint = '';
      clickCaptchaSolver.submittedTarget = null;
      clickCaptchaSolver.submittedFingerprint = '';
      clickCaptchaSolver.status = clickCaptchaSolver.enabled ? '等待点击验证码' : '未启用';
      notifyClickCaptchaSolverUpdate();
    }
    return false;
  }

  if (!clickCaptchaSolver.suspendedForAuthenticatedPage) {
    clickCaptchaSolver.suspendedForAuthenticatedPage = true;
    clickCaptchaSolver.autoClickToken += 1;
    clickCaptchaSolver.target = null;
    clickCaptchaSolver.fingerprint = '';
    clickCaptchaSolver.result = null;
    clickCaptchaSolver.status = '已进入选课系统，验证码识别已停止';
    grabLoginShield.clear();
    clearClickCaptchaSolverOverlay();
    if (grabPageStatusPanel) grabPageStatusPanel.classList.remove('is-solving-captcha');
    // 进入选课系统后主动释放空闲的 ONNX WASM Worker，显著降低长驻选课页内存占用；回退登录页时按需重建。
    if (typeof resetClickCaptchaWorker === 'function' && typeof clickCaptchaWorker !== 'undefined' && clickCaptchaWorker.worker) {
      resetClickCaptchaWorker(createClickCaptchaAuthenticatedPageError());
    }
    notifyClickCaptchaSolverUpdate();
  }
  return true;
}

async function runClickCaptchaSolver({ allowAutoClick = false, force = false } = {}) {
  if (suspendClickCaptchaSolverOnAuthenticatedPage()) {
    return getClickCaptchaSolverState();
  }
  if (clickCaptchaCapture.enabled) {
    grabLoginShield.clear();
    clickCaptchaSolver.status = '采样进行中，识别已暂停';
    notifyClickCaptchaSolverUpdate();
    return getClickCaptchaSolverState();
  }
  if (clickCaptchaSolver.running) return getClickCaptchaSolverState();

  const initialTarget = findClickCaptchaElement();
  if (!initialTarget) {
    clickCaptchaSolver.target = null;
    clickCaptchaSolver.status = '未找到点击验证码';
    clearClickCaptchaSolverOverlay();
    notifyClickCaptchaSolverUpdate();
    return getClickCaptchaSolverState();
  }

  const initialFingerprint = getClickCaptchaFingerprint(initialTarget);
  if (!force
    && initialTarget === clickCaptchaSolver.attemptedTarget
    && initialFingerprint === clickCaptchaSolver.attemptedFingerprint) {
    return getClickCaptchaSolverState();
  }

  clickCaptchaSolver.running = true;
  clickCaptchaSolver.lowConfidenceRefreshes = 0;
  clickCaptchaSolver.target = initialTarget;
  clickCaptchaSolver.status = '正在识别点击验证码';
  notifyClickCaptchaSolverUpdate();
  let loginSubmitted = false;
  let errorShieldShown = false;
  const automaticLoginRequested = allowAutoClick
    && clickCaptchaSolver.enabled
    && clickCaptchaSolver.autoClick;
  if (automaticLoginRequested) {
    grabLoginShield.show(GRAB_LOGIN_SHIELD_STATUS.LOADING, '正在识别验证码…');
    if (grabPageStatusPanel) grabPageStatusPanel.classList.add('is-solving-captcha');
  } else {
    grabLoginShield.clear();
  }
  try {
    let target = initialTarget;
    const canAutoClickNow = () => allowAutoClick
      && clickCaptchaSolver.enabled
      && clickCaptchaSolver.autoClick;

    while (true) {
      if (clickCaptchaSolver.lowConfidenceRefreshes > 0 && !canAutoClickNow()) {
        clickCaptchaSolver.status = '自动点击已关闭，已停止换图重试';
        break;
      }
      target = await prepareFourTargetClickCaptchaForSolver(target);
      if (suspendClickCaptchaSolverOnAuthenticatedPage()) {
        throw createClickCaptchaAuthenticatedPageError();
      }
      const fingerprint = getClickCaptchaFingerprint(target);
      clickCaptchaSolver.attemptedTarget = target;
      clickCaptchaSolver.attemptedFingerprint = fingerprint;
      const frame = getClickCaptchaFrame(target);
      if (frame.width !== CLICK_CAPTCHA_REFERENCE_WIDTH || frame.height !== CLICK_CAPTCHA_REFERENCE_HEIGHT) {
        throw new Error(`当前验证码尺寸 ${frame.width}x${frame.height} 与本地模型不兼容`);
      }
      const result = await solveClickCaptchaFrame(frame, CLICK_CAPTCHA_REQUIRED_TARGET_COUNT);
      if (suspendClickCaptchaSolverOnAuthenticatedPage()) {
        throw createClickCaptchaAuthenticatedPageError();
      }
      if (!document.contains(target) || getClickCaptchaFingerprint(target) !== fingerprint) {
        throw new Error('验证码在识别过程中已刷新');
      }

      clickCaptchaSolver.target = target;
      clickCaptchaSolver.fingerprint = fingerprint;
      clickCaptchaSolver.result = result;
      const autoEligible = isClickCaptchaAutoEligible(result);
      if (canAutoClickNow() && autoEligible) {
        const loginContext = await prepareClickCaptchaLogin(target);
        if (suspendClickCaptchaSolverOnAuthenticatedPage()) {
          throw createClickCaptchaAuthenticatedPageError();
        }
        if (!loginContext) {
          grabLoginShield.clear();
          clickCaptchaSolver.status = `${clickCaptchaSolver.loginStatus}，已标出识别顺序供人工处理`;
          renderClickCaptchaSolverOverlay();
          notifyClickCaptchaSolverUpdate();
          break;
        }
        clickCaptchaSolver.status = '正在按识别顺序点击';
        grabLoginShield.show(GRAB_LOGIN_SHIELD_STATUS.LOADING, '识别成功，正在登录…');
        renderClickCaptchaSolverOverlay();
        notifyClickCaptchaSolverUpdate();
        await dispatchClickCaptchaPoints(target, result, clickCaptchaSolver.autoClickToken);
        if (suspendClickCaptchaSolverOnAuthenticatedPage()) {
          throw createClickCaptchaAuthenticatedPageError();
        }
        const submitted = await submitClickCaptchaLogin(target, fingerprint, loginContext, clickCaptchaSolver.autoClickToken);
        if (submitted) {
          loginSubmitted = true;
          grabLoginShield.show(GRAB_LOGIN_SHIELD_STATUS.SUCCESS, '登录请求已提交，正在等待页面响应…');
        }
        clickCaptchaSolver.status = submitted
          ? `已提交登录，等待页面验证（分差 ${result.margin.toFixed(2)}）`
          : `已发送点击，等待页面验证（分差 ${result.margin.toFixed(2)}；${clickCaptchaSolver.loginStatus}）`;
        break;
      }

      if (result.backgroundResidual > CLICK_CAPTCHA_MAX_BACKGROUND_RESIDUAL) {
        clickCaptchaSolver.status = `页面背景与模型不匹配，已标点待人工确认（残差 ${result.backgroundResidual.toFixed(1)}）`;
        break;
      }

      if (autoEligible) {
        clickCaptchaSolver.status = `已标出识别顺序（分差 ${result.margin.toFixed(2)}）`;
        break;
      }

      if (canAutoClickNow()
        && clickCaptchaSolver.lowConfidenceRefreshes < CLICK_CAPTCHA_MAX_LOW_CONFIDENCE_REFRESH_ATTEMPTS) {
        clickCaptchaSolver.lowConfidenceRefreshes += 1;
        clickCaptchaSolver.status = `候选顺序接近，正在换图重试（${clickCaptchaSolver.lowConfidenceRefreshes}/${CLICK_CAPTCHA_MAX_LOW_CONFIDENCE_REFRESH_ATTEMPTS}，分差 ${result.margin.toFixed(2)}）`;
        grabLoginShield.show(GRAB_LOGIN_SHIELD_STATUS.LOADING, '结果不确定，正在换图重试…');
        clickCaptchaSolver.result = null;
        renderClickCaptchaSolverOverlay();
        notifyClickCaptchaSolverUpdate();
        target = await requestFreshClickCaptcha(target);
        continue;
      }

      clickCaptchaSolver.status = clickCaptchaSolver.lowConfidenceRefreshes > 0
        ? `连续换图后仍未达到自动点击门槛，已标点待人工确认（分差 ${result.margin.toFixed(2)}）`
        : `已生成候选顺序，但与次优方案接近，已标点待人工确认（分差 ${result.margin.toFixed(2)}）`;
      break;
    }
    renderClickCaptchaSolverOverlay();
  } catch (error) {
    if (error?.code === 'AUTHENTICATED_PAGE_REACHED') {
      grabLoginShield.clear();
      clearClickCaptchaSolverOverlay();
      clickCaptchaSolver.status = '已进入选课系统，验证码识别已停止';
    } else if (error?.code === 'AUTO_CLICK_CANCELLED') {
      grabLoginShield.clear();
      clickCaptchaSolver.status = '自动点击已取消，已保留标点供人工确认';
      renderClickCaptchaSolverOverlay();
    } else {
      clickCaptchaSolver.status = `识别未执行：${error.message}`;
      if (automaticLoginRequested) {
        errorShieldShown = true;
        grabLoginShield.show(GRAB_LOGIN_SHIELD_STATUS.ERROR, '自动登录未完成，请手动登录');
      }
      clearClickCaptchaSolverOverlay();
    }
  } finally {
    if (!loginSubmitted && !errorShieldShown) grabLoginShield.clear();
    if (grabPageStatusPanel) grabPageStatusPanel.classList.remove('is-solving-captcha');
    clickCaptchaSolver.running = false;
    notifyClickCaptchaSolverUpdate();
  }
  return getClickCaptchaSolverState();
}

async function pollClickCaptchaSolver() {
  if (!clickCaptchaSolver.enabled || clickCaptchaCapture.enabled) return;
  if (suspendClickCaptchaSolverOnAuthenticatedPage()) return;
  if (typeof isXkLogoutPaused === 'function' && isXkLogoutPaused()) return;
  if (clickCaptchaSolver.running) return;
  const target = findClickCaptchaElement();
  if (!target || !isReadyClickCaptchaElement(target)) return;
  const fingerprint = getClickCaptchaFingerprint(target);
  if (target === clickCaptchaSolver.attemptedTarget && fingerprint === clickCaptchaSolver.attemptedFingerprint) return;
  await runClickCaptchaSolver({ allowAutoClick: true });
}

function startClickCaptchaSolverMonitor() {
  if (clickCaptchaSolver.monitor) return;
  clickCaptchaSolver.monitor = setInterval(() => {
    // 页面不可见且当前已处于已登录静默态时跳过后台空转查询，降低空闲 CPU 唤醒。
    if (document.hidden && clickCaptchaSolver.suspendedForAuthenticatedPage) return;
    pollClickCaptchaSolver().catch(error => {
      grabLoginShield.clear();
      clickCaptchaSolver.status = `识别监控异常：${error.message}`;
      notifyClickCaptchaSolverUpdate();
    });
  }, CLICK_CAPTCHA_SOLVER_POLL_MS);
  pollClickCaptchaSolver().catch(() => {});
}

async function setClickCaptchaSolverEnabled(enabled) {
  clickCaptchaSolver.enabled = enabled;
  if (enabled) {
    clickCaptchaSolver.target = null;
    clickCaptchaSolver.fingerprint = '';
    clickCaptchaSolver.attemptedTarget = null;
    clickCaptchaSolver.attemptedFingerprint = '';
    clickCaptchaSolver.submittedTarget = null;
    clickCaptchaSolver.submittedFingerprint = '';
    clickCaptchaSolver.lowConfidenceRefreshes = 0;
    clickCaptchaSolver.result = null;
    clickCaptchaSolver.loginStatus = '未检测登录表单';
    clickCaptchaSolver.suspendedForAuthenticatedPage = false;
    clickCaptchaSolver.status = '等待点击验证码';
    startClickCaptchaSolverMonitor();
  } else {
    clickCaptchaSolver.autoClickToken += 1;
    clickCaptchaSolver.status = '识别已暂停';
    grabLoginShield.clear();
    clearClickCaptchaSolverOverlay();
  }
  await storageSet({ [CLICK_CAPTCHA_SOLVER_ENABLED_KEY]: enabled });
  notifyClickCaptchaSolverUpdate();
  return getClickCaptchaSolverState();
}

async function setClickCaptchaAutoClick(enabled) {
  if (!enabled) clickCaptchaSolver.autoClickToken += 1;
  clickCaptchaSolver.autoClick = enabled;
  if (!enabled) grabLoginShield.clear();
  await storageSet({ [CLICK_CAPTCHA_AUTO_CLICK_KEY]: enabled });
  clickCaptchaSolver.status = enabled
    ? '自动点击与自动登录已开启，低置信会换图重试'
    : '仅标出识别顺序，不会自动点击';
  notifyClickCaptchaSolverUpdate();
  return getClickCaptchaSolverState();
}

async function initializeClickCaptchaSolver() {
  try {
    const settings = await storageGet([CLICK_CAPTCHA_SOLVER_ENABLED_KEY, CLICK_CAPTCHA_AUTO_CLICK_KEY]);
    // 自动登录是发布版默认行为；只有用户显式关闭时才暂停。
    clickCaptchaSolver.enabled = settings[CLICK_CAPTCHA_SOLVER_ENABLED_KEY] !== false;
    clickCaptchaSolver.autoClick = settings[CLICK_CAPTCHA_AUTO_CLICK_KEY] !== false;
    grabLoginShield.resolveAutomation(clickCaptchaSolver.enabled && clickCaptchaSolver.autoClick);
    clickCaptchaSolver.status = clickCaptchaSolver.enabled ? '等待点击验证码' : '未启用';
    if (clickCaptchaSolver.enabled) startClickCaptchaSolverMonitor();
    notifyClickCaptchaSolverUpdate();
  } catch {
    clickCaptchaSolver.status = '本地设置读取失败';
    grabLoginShield.clear();
  }
}

async function getClickCaptchaSamples() {
  const data = await storageGet([CLICK_CAPTCHA_SAMPLE_COUNT_KEY]);
  const count = Number(data[CLICK_CAPTCHA_SAMPLE_COUNT_KEY] || 0);
  if (count === 0) return [];
  const keys = Array.from({ length: count }, (_, i) =>
    CLICK_CAPTCHA_SAMPLE_KEY_PREFIX + String(i + 1).padStart(4, '0'));
  const result = await storageGet(keys);
  return keys.map(k => result[k]).filter(Boolean);
}

async function getClickCaptchaCaptureState() {
  const data = await storageGet([
    CLICK_CAPTCHA_SAMPLE_COUNT_KEY,
    CLICK_CAPTCHA_SKIPPED_THREE_COUNT_KEY
  ]);
  const count = Number(data[CLICK_CAPTCHA_SAMPLE_COUNT_KEY] || 0);
  clickCaptchaCapture.skippedThreeTargetCount = Number(data[CLICK_CAPTCHA_SKIPPED_THREE_COUNT_KEY] || 0);
  return {
    enabled: clickCaptchaCapture.enabled,
    refreshing: clickCaptchaCapture.refreshing,
    ready: Boolean(clickCaptchaCapture.target && document.contains(clickCaptchaCapture.target)),
    pendingClicks: clickCaptchaCapture.current?.clicks.length || 0,
    expectedClicks: clickCaptchaCapture.current?.expectedClicks || clickCaptchaCapture.expectedClicks,
    sampleCount: count,
    skippedThreeTargetCount: clickCaptchaCapture.skippedThreeTargetCount,
    maxSampleCount: CLICK_CAPTCHA_SAMPLE_MAX_COUNT,
    status: clickCaptchaCapture.status,
    target: clickCaptchaCapture.target ? describeCaptureElement(clickCaptchaCapture.target) : null
  };
}

function notifyClickCaptchaCaptureUpdate(action = 'clickCaptchaCaptureUpdate') {
  getClickCaptchaCaptureState()
    .then(state => chrome.runtime.sendMessage({ action, state }))
    .catch(() => {});
}

async function saveClickCaptchaSample() {
  const current = clickCaptchaCapture.current;
  if (!current || current.clicks.length !== current.expectedClicks) return;

  const data = await storageGet([CLICK_CAPTCHA_SAMPLE_COUNT_KEY]);
  const count = Number(data[CLICK_CAPTCHA_SAMPLE_COUNT_KEY] || 0);
  if (count >= CLICK_CAPTCHA_SAMPLE_MAX_COUNT) {
    clickCaptchaCapture.status = `已达到 ${CLICK_CAPTCHA_SAMPLE_MAX_COUNT} 条上限，请先导出`;
    clickCaptchaCapture.current = null;
    clickCaptchaCapture.enabled = false;
    renderClickCaptchaOverlay();
    notifyClickCaptchaCaptureUpdate();
    return;
  }

  const id = String(count + 1).padStart(4, '0');
  const key = CLICK_CAPTCHA_SAMPLE_KEY_PREFIX + id;
  await storageSet({
    [CLICK_CAPTCHA_SAMPLE_COUNT_KEY]: count + 1,
    [key]: {
      id,
      createdAt: new Date().toISOString(),
      imageDataUrl: current.imageDataUrl,
      image: current.image,
      targetCount: current.expectedClicks,
      clicks: current.clicks
    }
  });
  clickCaptchaCapture.current = null;
  clickCaptchaCapture.enabled = false;
  clickCaptchaCapture.refreshing = true;
  clickCaptchaCapture.status = `样本 ${id} 已保存，正在刷新验证码`;
  renderClickCaptchaOverlay();
  notifyClickCaptchaCaptureUpdate('clickCaptchaSampleSaved');
  try {
    await refreshClickCaptchaAndResume(id);
  } catch (error) {
    clickCaptchaCapture.enabled = false;
    clickCaptchaCapture.refreshing = false;
    clickCaptchaCapture.current = null;
    clickCaptchaCapture.status = `样本 ${id} 已保存，自动刷新失败：${error.message}`;
    renderClickCaptchaOverlay();
    notifyClickCaptchaCaptureUpdate('clickCaptchaSampleSaved');
  }
}

async function setClickCaptchaCaptureEnabled(enabled) {
  if (enabled) grabLoginShield.clear();
  if (!enabled) {
    clickCaptchaCapture.enabled = false;
    clickCaptchaCapture.current = null;
    clickCaptchaCapture.refreshing = false;
    clickCaptchaCapture.status = '采样已停止';
    renderClickCaptchaOverlay();
    return await getClickCaptchaCaptureState();
  }

  const target = findClickCaptchaElement();
  if (!target) {
    clickCaptchaCapture.enabled = false;
    clickCaptchaCapture.target = null;
    clickCaptchaCapture.status = '未找到可采样的验证码图片';
    renderClickCaptchaOverlay();
    return await getClickCaptchaCaptureState();
  }

  clickCaptchaCapture.enabled = false;
  clickCaptchaCapture.target = target;
  clickCaptchaCapture.current = null;
  clickCaptchaCapture.refreshing = false;
  let prepared;
  try {
    prepared = await ensureFourTargetClickCaptcha(target);
  } catch (error) {
    clickCaptchaCapture.enabled = false;
    clickCaptchaCapture.refreshing = false;
    clickCaptchaCapture.status = `准备四字验证码失败：${error.message}`;
    renderClickCaptchaOverlay();
    return await getClickCaptchaCaptureState();
  }

  clickCaptchaCapture.enabled = true;
  clickCaptchaCapture.target = prepared.target;
  clickCaptchaCapture.refreshing = false;
  clickCaptchaCapture.expectedClicks = CLICK_CAPTCHA_REQUIRED_TARGET_COUNT;
  clickCaptchaCapture.status = prepared.refreshCount
    ? '已跳过三字验证码，请正常手动点击 4 个目标字'
    : '已锁定验证码，请正常手动点击 4 个目标字';
  renderClickCaptchaOverlay();
  return await getClickCaptchaCaptureState();
}

async function discardLastClickCaptchaSample() {
  const data = await storageGet([CLICK_CAPTCHA_SAMPLE_COUNT_KEY]);
  const count = Number(data[CLICK_CAPTCHA_SAMPLE_COUNT_KEY] || 0);
  if (count === 0) return await getClickCaptchaCaptureState();
  const key = CLICK_CAPTCHA_SAMPLE_KEY_PREFIX + String(count).padStart(4, '0');
  await storageRemove([key]);
  await storageSet({ [CLICK_CAPTCHA_SAMPLE_COUNT_KEY]: count - 1 });
  clickCaptchaCapture.status = '已删除最近一条样本';
  return await getClickCaptchaCaptureState();
}

// 在页面自身的点击处理前记录图像，避免最后一次点击触发验证码刷新后丢失原图。
document.addEventListener('pointerdown', event => {
  if (!clickCaptchaCapture.enabled || clickCaptchaCapture.saving || event.button !== 0 || !event.isPrimary) return;
  let target = clickCaptchaCapture.target;
  if (!target || !document.contains(target) || !isVisibleCaptureElement(target)) {
    target = findClickCaptchaElement();
    clickCaptchaCapture.target = target;
  }
  if (!target) {
    clickCaptchaCapture.status = '验证码图片已变化，请重新开始采样';
    clickCaptchaCapture.enabled = false;
    renderClickCaptchaOverlay();
    notifyClickCaptchaCaptureUpdate();
    return;
  }

  const rect = target.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
    return;
  }

  try {
    if (!clickCaptchaCapture.current) {
      const source = getClickCaptchaSource(target);
      if (source.targetCount !== CLICK_CAPTCHA_REQUIRED_TARGET_COUNT) {
        clickCaptchaCapture.enabled = false;
        clickCaptchaCapture.refreshing = true;
        clickCaptchaCapture.status = '检测到三字验证码，正在刷新为四字';
        renderClickCaptchaOverlay();
        notifyClickCaptchaCaptureUpdate();
        ensureFourTargetClickCaptcha(target)
          .then(prepared => {
            clickCaptchaCapture.target = prepared.target;
            clickCaptchaCapture.expectedClicks = CLICK_CAPTCHA_REQUIRED_TARGET_COUNT;
            clickCaptchaCapture.enabled = true;
            clickCaptchaCapture.refreshing = false;
            clickCaptchaCapture.status = '已跳过三字验证码，请正常手动点击 4 个目标字';
            renderClickCaptchaOverlay();
            notifyClickCaptchaCaptureUpdate();
          })
          .catch(error => {
            clickCaptchaCapture.enabled = false;
            clickCaptchaCapture.refreshing = false;
            clickCaptchaCapture.status = `准备四字验证码失败：${error.message}`;
            renderClickCaptchaOverlay();
            notifyClickCaptchaCaptureUpdate();
          });
        return;
      }
      clickCaptchaCapture.current = {
        imageDataUrl: source.dataUrl,
        expectedClicks: CLICK_CAPTCHA_REQUIRED_TARGET_COUNT,
        image: {
          width: source.width,
          height: source.height,
          displayedWidth: Math.round(rect.width),
          displayedHeight: Math.round(rect.height),
          sourcePath: source.sourcePath,
          element: source.element
        },
        clicks: []
      };
    }

    const image = clickCaptchaCapture.current.image;
    const relativeX = (event.clientX - rect.left) / rect.width;
    const relativeY = (event.clientY - rect.top) / rect.height;
    clickCaptchaCapture.current.clicks.push({
      order: clickCaptchaCapture.current.clicks.length + 1,
      x: Math.round(relativeX * image.width),
      y: Math.round(relativeY * image.height),
      relativeX: Number(relativeX.toFixed(6)),
      relativeY: Number(relativeY.toFixed(6))
    });
    clickCaptchaCapture.status = `已记录 ${clickCaptchaCapture.current.clicks.length}/${clickCaptchaCapture.current.expectedClicks} 次点击`;
    renderClickCaptchaOverlay();

    if (clickCaptchaCapture.current.clicks.length === clickCaptchaCapture.current.expectedClicks) {
      clickCaptchaCapture.saving = true;
      saveClickCaptchaSample()
        .catch(error => {
          clickCaptchaCapture.status = `保存失败：${error.message}`;
          notifyClickCaptchaCaptureUpdate();
        })
        .finally(() => {
          clickCaptchaCapture.saving = false;
        });
    } else {
      notifyClickCaptchaCaptureUpdate();
    }
  } catch (error) {
    clickCaptchaCapture.status = `采样失败：${error.message}`;
    clickCaptchaCapture.current = null;
    notifyClickCaptchaCaptureUpdate();
  }
}, true);

window.addEventListener('scroll', renderClickCaptchaOverlay, true);
let overlayPositionFrame = 0;
function scheduleOverlayReposition() {
  // 仅当登录页采样或识别浮层处于激活状态时才执行重定位，课程页滚动零开销。
  const hasActiveCapture = Boolean(clickCaptchaCapture.enabled && clickCaptchaCapture.target);
  const hasActiveSolver = Boolean(clickCaptchaSolver.result && clickCaptchaSolver.target);
  if (!hasActiveCapture && !hasActiveSolver) return;
  if (overlayPositionFrame) return;
  const run = () => {
    overlayPositionFrame = 0;
    if (hasActiveCapture) renderClickCaptchaOverlay();
    if (hasActiveSolver) renderClickCaptchaSolverOverlay();
  };
  if (typeof window.requestAnimationFrame === 'function') {
    overlayPositionFrame = window.requestAnimationFrame(run);
  } else {
    run();
  }
}

window.addEventListener('scroll', scheduleOverlayReposition, { capture: true, passive: true });
window.addEventListener('resize', scheduleOverlayReposition, { passive: true });

// ============ 消息监听（与popup通信）============
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.action !== 'string') return undefined;
  if (msg.action === 'grabTaskLeaseRevoked') {
    const state = revokeGrabTaskLease(msg.taskId);
    sendResponse({ ok: true, state });
    return undefined;
  } else if (msg.action === 'startGrab') {
    startGrab(msg.taskConfig || msg.targets || msg.courseNames, msg.interval);
    sendResponse({ ok: true, state: getStateSnapshot() });
    return undefined;
  } else if (msg.action === 'stopGrab') {
    stopGrab();
    sendResponse({ ok: true, state: getStateSnapshot() });
    return undefined;
  } else if (['runGrabNow', 'runNow', 'requestRunNow'].includes(msg.action)) {
    sendResponse({ ...runNowGrab(), state: getStateSnapshot() });
    return undefined;
  } else if (msg.action === 'getGrabStatus') {
    sendResponse({ ok: true, state: getStateSnapshot() });
    return undefined;
  } else if (msg.action === 'getGrabDiagnostics') {
    const state = getStateSnapshot();
    sendResponse({
      ok: true,
      diagnostics: {
        phase: state.phase,
        running: Boolean(state.running),
        round: Number(state.round) || 0,
        interval: Number(state.interval) || 0,
        totalGroups: Number(state.totalGroups) || 0,
        completedGroups: Number(state.completedGroups) || 0,
        initialTargetCount: Number(state.initialTargetCount) || 0,
        scanFailures: Number(state.scanFailures) || 0,
        structureFailures: Number(state.structureFailures) || 0,
        lastTransientOutcome: state.lastTransientOutcome || null,
        lastScan: state.lastScan || null,
        authRecoveryStage: state.authRecovery?.pending ? state.authRecovery.stage : null,
        backgroundTimerWorkerActive: Boolean(grabBackgroundTimer?.isWorkerActive?.()),
        currentQueryScope: normalizeCourseScope(getCurrentPageQueryScope()) || null
      }
    });
    return undefined;
  } else if (msg.action === 'importFavoriteCourses') {
    importFavoriteCourseTargets()
      .then(result => sendResponse(result))
      .catch(error => sendResponse({ ok: false, code: 'IMPORT_FAILED', message: error?.message || '导入收藏课程失败' }));
    return true;
  } else if (msg.action === 'getClickCaptchaCaptureStatus') {
    getClickCaptchaCaptureState().then(state => sendResponse({ ok: true, state }));
    return true;
  } else if (msg.action === 'setClickCaptchaCaptureEnabled') {
    setClickCaptchaCaptureEnabled(Boolean(msg.enabled))
      .then(state => sendResponse({ ok: true, state }));
    return true;
  } else if (msg.action === 'discardLastClickCaptchaSample') {
    discardLastClickCaptchaSample().then(state => sendResponse({ ok: true, state }));
    return true;
  } else if (msg.action === 'getClickCaptchaSolverStatus') {
    sendResponse({ ok: true, state: getClickCaptchaSolverState() });
    return undefined;
  } else if (msg.action === 'getClickCaptchaManualStatus') {
    sendResponse(getClickCaptchaManualStatus());
    return undefined;
  } else if (msg.action === 'setClickCaptchaSolverEnabled') {
    setClickCaptchaSolverEnabled(Boolean(msg.enabled))
      .then(state => sendResponse({ ok: true, state }))
      .catch(error => sendResponse({ ok: false, error: error.message, state: getClickCaptchaSolverState() }));
    return true;
  } else if (msg.action === 'setClickCaptchaAutoClick') {
    setClickCaptchaAutoClick(Boolean(msg.enabled))
      .then(state => sendResponse({ ok: true, state }))
      .catch(error => sendResponse({ ok: false, error: error.message, state: getClickCaptchaSolverState() }));
    return true;
  } else if (msg.action === 'runClickCaptchaSolver') {
    // 手动“重新识别”只标出顺序，不触发点击或提交。
    runClickCaptchaSolver({ allowAutoClick: false, force: true })
      .then(state => sendResponse({ ok: true, state }))
      .catch(error => sendResponse({ ok: false, error: error.message, state: getClickCaptchaSolverState() }));
    return true;
  } else if (msg.action === 'clearClickCaptchaSolverOverlay') {
    clearClickCaptchaSolverOverlay();
    sendResponse({ ok: true, state: getClickCaptchaSolverState() });
    return undefined;
  }
  return undefined;
});

// 选课系统主动退出登录保护：用户在已登录页点击“退出/注销”后暂停自动重登，并提供一键恢复按钮。
const XK_LOGOUT_PAUSE_KEY = 'nju_xk_logout_pause_v1';
const XK_LOGOUT_PAUSE_WINDOW_MS = 30000;
const XK_LOGOUT_TEXT_PATTERN = /^(?:安全)?退出(?:登录)?$|^注销(?:登录)?$|^logout$/i;

function markXkLogoutPause() {
  try {
    sessionStorage.setItem(XK_LOGOUT_PAUSE_KEY, JSON.stringify({
      until: Date.now() + XK_LOGOUT_PAUSE_WINDOW_MS
    }));
  } catch {}
  try {
    chrome.runtime?.sendMessage?.({ action: 'authLogoutDetected' })?.catch?.(() => {});
  } catch {}
}

function clearXkLogoutPause() {
  try {
    sessionStorage.removeItem(XK_LOGOUT_PAUSE_KEY);
  } catch {}
  document.getElementById('nju-xk-logout-notice')?.remove();
}

function renderXkLogoutNotice() {
  if (!document.body || document.getElementById('nju-xk-logout-notice')) return;
  const notice = document.createElement('div');
  notice.id = 'nju-xk-logout-notice';
  notice.setAttribute('role', 'status');
  notice.style.cssText = 'box-sizing:border-box;position:fixed;top:16px;right:24px;z-index:2147483647;display:flex;align-items:center;gap:10px;padding:10px 14px;border-radius:999px;border:1px solid rgba(15,23,42,0.12);background:rgba(250,251,253,0.94);color:#1d1d1f;font:600 13px/1.3 -apple-system,BlinkMacSystemFont,sans-serif;box-shadow:0 10px 28px rgba(0,0,0,0.12)';
  const text = document.createElement('span');
  text.textContent = '已退出选课系统，本次暂停自动登录';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = '立即自动登录';
  btn.style.cssText = 'box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;margin:0;padding:5px 11px;border:0;border-radius:999px;background:#634798;color:#fff;font:600 12px/1.2 -apple-system,BlinkMacSystemFont,sans-serif;white-space:nowrap;cursor:pointer';
  btn.addEventListener('click', () => {
    clearXkLogoutPause();
    void runClickCaptchaSolver({ allowAutoClick: true, force: true });
  });
  const close = document.createElement('button');
  close.type = 'button';
  close.setAttribute('aria-label', '关闭提示');
  close.style.cssText = 'box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:24px;height:24px;margin:0;padding:0;border:0;border-radius:50%;background:rgba(15,23,42,0.08);color:#4b5563;line-height:0;cursor:pointer';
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
    close.appendChild(svg);
  } else {
    close.textContent = '×';
  }
  close.addEventListener('click', () => notice.remove());
  notice.append(text, btn, close);
  document.body.appendChild(notice);
}

function isXkLogoutPaused() {
  // 正在执行抢课掉线自动恢复时不被旧退登标记阻断。
  if (typeof grabAuthRecovery !== 'undefined' && grabAuthRecovery?.pending) return false;
  try {
    const raw = sessionStorage.getItem(XK_LOGOUT_PAUSE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    const until = Number(parsed?.until) || 0;
    if (!until || until <= Date.now()) {
      sessionStorage.removeItem(XK_LOGOUT_PAUSE_KEY);
      document.getElementById('nju-xk-logout-notice')?.remove();
      return false;
    }
    grabLoginShield.clear();
    renderXkLogoutNotice();
    return true;
  } catch {
    return false;
  }
}

function installXkLogoutIntentWatcher() {
  if (!document?.addEventListener) return;
  const handleIntent = event => {
    if (event?.isTrusted === false) return;
    if (!isGrabAuthenticatedPage()) return;
    const el = event?.target?.closest?.('a, button, [role="button"], [onclick], li, span, [id*="logout" i], [class*="logout" i], [title*="退出"], [title*="注销"]');
    if (!el || el.closest?.('.nju-grab-status-panel, #nju-grab-radar-host')) return;
    const attrs = [
      el.getAttribute?.('href'),
      el.getAttribute?.('onclick'),
      el.id,
      typeof el.className === 'string' ? el.className : '',
      el.getAttribute?.('title')
    ].filter(Boolean).join(' ');
    const text = String(el.textContent || '').replace(/\s+/g, ' ').trim();
    if (/logout|logoff|signout/i.test(attrs)
      || /(?:安全)?退出(?:登录)?|注销/.test(attrs)
      || (text.length > 0 && text.length <= 16 && XK_LOGOUT_TEXT_PATTERN.test(text))) {
      markXkLogoutPause();
    }
  };
  document.addEventListener('pointerdown', handleIntent, true);
  document.addEventListener('click', handleIntent, true);
}

// 迁移：清除旧版单 key 数组格式的残留数据（v5.0 之前的格式）
storageRemove(['nju_click_captcha_samples_v1']).catch(() => {});
installXkLogoutIntentWatcher();
void Promise.resolve(grabTaskRestoreReady).finally(() => initializeClickCaptchaSolver());
