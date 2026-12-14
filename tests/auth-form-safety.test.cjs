'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const vm = require('node:vm');

const commonSource = readFileSync(resolve(__dirname, '..', 'auth-common.js'), 'utf8');
const fastSource = readFileSync(resolve(__dirname, '..', 'auth-login-fast.js'), 'utf8');
const controllerSource = readFileSync(resolve(__dirname, '..', 'auth-form-controller.js'), 'utf8');

function createDomSandbox({
  pathname = '/authserver/login',
  search = '',
  referrer = '',
  settings = {
    nju_enabled: true,
    nju_auto_click: true,
    nju_user: '201250001',
    nju_pass: 'secret-pass'
  },
  errorText = '',
  sliderSolve = async () => ({ ok: true, match: { moveLength: 100, confidence: 0.9, margin: 0.3 } }),
  checkNeedsCaptcha = async () => ({ ok: true, status: 200, json: async () => ({ isNeed: false }) }),
  sessionStore = new Map(),
  runtimeHandler = async () => ({ ok: false })
} = {}) {
  const attrs = new Map();
  const styles = new Map();
  const appendedHead = [];
  const appendedBody = [];
  const timers = [];
  const docListeners = new Map();
  let submitCalls = 0;
  let storageGetCalls = 0;

  const docEl = {
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    hasAttribute(k) { return attrs.has(k); },
    removeAttribute(k) { attrs.delete(k); },
    style: {
      setProperty(k, v) { styles.set(k, String(v)); },
      getPropertyValue(k) { return styles.get(k) || ''; },
      removeProperty(k) { styles.delete(k); }
    },
    appendChild(node) { appendedHead.push(node); return node; }
  };

  const errorNode = errorText ? {
    isConnected: true,
    textContent: errorText,
    getClientRects: () => [{}]
  } : null;

  const usernameInput = { value: '', dispatchEvent() {}, removeAttribute() {}, setAttribute() {} };
  const passwordInput = { value: '', dispatchEvent() {}, removeAttribute() {}, setAttribute() {} };
  const saltPasswordInput = { value: '', dispatchEvent() {}, removeAttribute() {}, setAttribute() {} };
  const saltInput = { value: '1234567890abcdef' };
  const submitButton = { click() {} };
  const form = {
    isConnected: true,
    getClientRects: () => [{}],
    querySelector(sel) {
      if (sel === 'input[name="username"]') return usernameInput;
      if (sel === '#password') return passwordInput;
      if (sel === '#saltPassword') return saltPasswordInput;
      if (sel === '#pwdEncryptSalt') return saltInput;
      if (sel === '#login_submit') return submitButton;
      return null;
    }
  };

  const noticeNodes = new Map();
  const createEl = tag => {
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      textContent: '',
      dataset: {},
      style: {},
      children: [],
      listeners: new Map(),
      setAttribute() {},
      addEventListener(type, fn) { this.listeners.set(type, fn); },
      remove() {
        if (this.id) noticeNodes.delete(this.id);
      },
      append(...nodes) { this.children.push(...nodes); },
      appendChild(node) { this.children.push(node); return node; },
      querySelector(sel) {
        if (sel === '[data-nju-captcha-status-icon]') return this.children[0];
        if (sel === '[data-nju-captcha-status-text]') return this.children[1];
        if (sel === '[data-nju-captcha-status-action]') return this.children[2] || null;
        if (sel === '[data-nju-captcha-status-close]') return this.children[3] || null;
        return null;
      }
    };
    return el;
  };

  const documentRef = {
    referrer,
    documentElement: docEl,
    head: { appendChild(node) { appendedHead.push(node); if (node.id) noticeNodes.set(node.id, node); return node; } },
    body: { appendChild(node) { appendedBody.push(node); if (node.id) noticeNodes.set(node.id, node); return node; } },
    scripts: [{ textContent: 'var captchaSwitch = "2";' }],
    getElementById(id) {
      if (id === 'sliderCaptchaDiv') return {};
      return noticeNodes.get(id) || null;
    },
    querySelectorAll(sel) {
      if (sel === 'form#pwdFromId') return [form];
      if (errorNode && sel === '#showErrorTip') return [errorNode];
      return [];
    },
    createElement: createEl,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchKeydown(key) {
      for (const fn of docListeners.get('keydown') || []) {
        fn({ key, preventDefault() {} });
      }
    }
  };

  const sessionStorageRef = {
    getItem: key => (sessionStore.has(key) ? sessionStore.get(key) : null),
    setItem: (key, val) => { sessionStore.set(key, String(val)); },
    removeItem: key => { sessionStore.delete(key); }
  };

  function FakeHTMLFormElement() {}
  FakeHTMLFormElement.prototype.submit = function submit() { submitCalls += 1; };
  function FakeHTMLInputElement() {}
  function FakeHTMLTextAreaElement() {}
  class FakeEvent { constructor(type) { this.type = type; } }

  const href = `https://authserver.nju.edu.cn${pathname}${search}`;
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    Date,
    Error,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Set,
    Map,
    Promise,
    JSON,
    URL,
    URLSearchParams,
    performance: { now: () => 100 },
    setTimeout(fn, ms) {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const entry = timers.find(item => item.id === id);
      if (entry) entry.cleared = true;
    },
    requestAnimationFrame(fn) { fn(); },
    MutationObserver: class { observe() {} disconnect() {} },
    Event: FakeEvent,
    HTMLFormElement: FakeHTMLFormElement,
    HTMLInputElement: FakeHTMLInputElement,
    HTMLTextAreaElement: FakeHTMLTextAreaElement,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    document: documentRef,
    location: { origin: 'https://authserver.nju.edu.cn', pathname, search, href, reload() {} },
    sessionStorage: sessionStorageRef,
    fetch: checkNeedsCaptcha,
    chrome: {
      storage: {
        local: {
          get: async () => {
            storageGetCalls += 1;
            return { ...settings };
          }
        }
      },
      runtime: {
        sendMessage: runtimeHandler
      }
    },
    NjuAuthSliderCaptcha: {
      solve: sliderSolve,
      encryptForPage: async pass => `enc:${pass}`
    }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  return {
    sandbox,
    documentRef,
    attrs,
    styles,
    timers,
    sessionStore,
    get submitCalls() { return submitCalls; },
    get storageGetCalls() { return storageGetCalls; },
    runCommon() {
      vm.runInContext(commonSource, sandbox, { filename: 'auth-common.js' });
    },
    runFast() {
      vm.runInContext(fastSource, sandbox, { filename: 'auth-login-fast.js' });
    },
    runController() {
      vm.runInContext(controllerSource, sandbox, { filename: 'auth-form-controller.js' });
    }
  };
}

test('auth-common parses service targets, host exclusions, and HTML error classifications', () => {
  const harness = createDomSandbox();
  harness.runCommon();
  const common = harness.sandbox.NjuAuthCommon;

  const service = common.describeAuthService('https://authserver.nju.edu.cn/authserver/login?service=https%3A%2F%2Fxk.nju.edu.cn%2Fxsxkapp%2Fsys%2Fxsxkapp%2F*default%2Findex.do');
  assert.equal(service.host, 'xk.nju.edu.cn');
  assert.equal(service.label, '本科生选课');

  const lmsService = common.describeAuthService('?service=https%3A%2F%2Flms.nju.edu.cn%2Fuser%2Findex');
  assert.equal(lmsService.host, 'lms.nju.edu.cn');
  assert.equal(lmsService.label, '智慧南雍');

  const excluded = common.isServiceExcluded('?service=https%3A%2F%2Fsub.cw.nju.edu.cn%2Fpay', ['https://cw.nju.edu.cn/login']);
  assert.equal(excluded.excluded, true);
  assert.equal(excluded.label, '财务平台');

  const credsErr = common.classifyAuthHtmlResponse('<div id="showErrorTip">您提供的用户名或者密码有误</div>');
  assert.equal(credsErr.code, 'INVALID_CREDENTIALS');
  assert.equal(credsErr.needsCredentialUpdate, true);

  const mfaErr = common.classifyAuthHtmlResponse('<div class="auth_error">需要短信验证完成二次验证</div>');
  assert.equal(mfaErr.code, 'MFA_REQUIRED');

  const pwdChangeErr = common.classifyAuthHtmlResponse('<p>您的密码属于弱密码，请先修改密码</p>');
  assert.equal(pwdChangeErr.code, 'PASSWORD_CHANGE_REQUIRED');
});

test('auth-login-fast unlocks the form shield when slider runtime throws', async () => {
  const harness = createDomSandbox({
    checkNeedsCaptcha: async () => ({ ok: true, status: 200, json: async () => ({ isNeed: true }) }),
    sliderSolve: async () => { throw new Error('network boom'); }
  });
  harness.runCommon();
  harness.runFast();
  const outcome = await harness.sandbox.NjuAuthLoginFastPath.getResult();
  assert.equal(outcome.kind, 'error');
  assert.equal(harness.attrs.has('data-nju-ai-status'), false, 'error path must unlock form shield');
});

test('auth-login-fast escapes CSS message safely and applies a bounded lease', async () => {
  const harness = createDomSandbox({
    checkNeedsCaptcha: async () => ({ ok: true, status: 200, json: async () => ({ isNeed: false }) })
  });
  harness.runCommon();
  harness.runFast();
  await harness.sandbox.NjuAuthLoginFastPath.getResult();
  const rawMsg = harness.styles.get('--nju-ai-msg');
  assert.ok(rawMsg && rawMsg.startsWith('"') && rawMsg.endsWith('"'));
  assert.ok(harness.timers.some(t => !t.cleared && t.ms > 0), 'shield must carry a bounded auto-unlock timer');
});

test('auth-form-controller halts submission when authserver reports an error message', async () => {
  const harness = createDomSandbox({
    errorText: '您提供的用户名或者密码有误'
  });
  harness.runCommon();
  harness.runFast();
  harness.runController();
  await harness.sandbox.NjuAuthLoginFastPath.getResult();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.submitCalls, 0, 'must not auto-submit when server error is visible');
  assert.equal(harness.attrs.has('data-nju-ai-status'), false, 'shield must be cleared on auth error');
});

test('auth-form-controller trips loop breaker after repeated rapid submits for the same user', async () => {
  const sessionStore = new Map();
  sessionStore.set('nju_auth_submit_guard_v1', JSON.stringify({
    username: '201250001',
    count: 2,
    lastAt: Date.now()
  }));
  const harness = createDomSandbox({ sessionStore });
  harness.runCommon();
  harness.runFast();
  harness.runController();
  const outcome = await harness.sandbox.NjuAuthLoginFastPath.getResult();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(outcome.kind, 'auth-blocked');
  assert.equal(harness.submitCalls, 0, 'must trip circuit breaker after repeated rapid attempts');
});

test('explicit logout cooldown prevents immediate automatic re-login', async () => {
  const harness = createDomSandbox({
    referrer: 'https://authserver.nju.edu.cn/authserver/logout'
  });
  harness.runCommon();
  harness.runFast();
  harness.runController();
  const outcome = await harness.sandbox.NjuAuthLoginFastPath.getResult();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(outcome.kind, 'logout-paused');
  assert.equal(harness.submitCalls, 0, 'must not auto re-login right after explicit logout');
});

test('excluded target service skips automatic login cleanly', async () => {
  const harness = createDomSandbox({
    search: '?service=https%3A%2F%2Fcw.nju.edu.cn%2Ffinance',
    settings: {
      nju_enabled: true,
      nju_auto_click: true,
      nju_user: '201250001',
      nju_pass: 'secret-pass',
      nju_auth_excluded_hosts: ['cw.nju.edu.cn']
    }
  });
  harness.runCommon();
  harness.runFast();
  harness.runController();
  const outcome = await harness.sandbox.NjuAuthLoginFastPath.getResult();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(outcome.kind, 'service-excluded');
  assert.equal(harness.submitCalls, 0, 'excluded service must not auto-submit');
});

test('pressing Escape during fast login unlocks the form and cancels submission', async () => {
  let resolveCaptchaCheck;
  const harness = createDomSandbox({
    checkNeedsCaptcha: () => new Promise(resolve => { resolveCaptchaCheck = resolve; })
  });
  harness.runCommon();
  harness.runFast();
  harness.runController();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.attrs.get('data-nju-ai-status'), 'loading');
  harness.documentRef.dispatchKeydown('Escape');
  assert.equal(harness.attrs.has('data-nju-ai-status'), false, 'Escape must immediately unlock form shield');
  resolveCaptchaCheck({ ok: true, status: 200, json: async () => ({ isNeed: false }) });
  const outcome = await harness.sandbox.NjuAuthLoginFastPath.getResult();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(outcome.kind, 'user-cancelled');
  assert.equal(harness.submitCalls, 0, 'cancelled login must not submit');
});

test('auth-form-controller reuses fast-path settings without redundant storage reads', async () => {
  const harness = createDomSandbox();
  harness.runCommon();
  harness.runFast();
  await harness.sandbox.NjuAuthLoginFastPath.getResult();
  assert.equal(harness.storageGetCalls, 1);
  harness.runController();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.storageGetCalls, 1, 'document_idle controller should reuse fast-path prepared settings');
  assert.equal(harness.submitCalls, 1);
});

test('302 logout from authserver index.do pauses auto re-login and exposes persistent manual login button', async () => {
  const sessionStore = new Map();
  sessionStore.set('nju_auth_submit_guard_v1', JSON.stringify({
    username: '201250001',
    count: 1,
    lastAt: Date.now()
  }));
  const harness = createDomSandbox({
    referrer: 'https://authserver.nju.edu.cn/authserver/index.do',
    sessionStore
  });
  harness.runCommon();
  harness.runFast();
  harness.runController();
  const outcome = await harness.sandbox.NjuAuthLoginFastPath.getResult();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(outcome.kind, 'logout-paused');
  assert.equal(harness.submitCalls, 0, '302 logout from authserver index.do must not auto re-login');
  assert.equal(sessionStore.has('nju_auth_submit_guard_v1'), false, 'logout pause must clear prior submit guard');

  const notice = harness.documentRef.getElementById('nju-captcha-status-notice');
  const actionBtn = notice.querySelector('[data-nju-captcha-status-action]');
  assert.ok(actionBtn && actionBtn.textContent === '立即自动登录', 'must expose a persistent one-click auto-login button');
  actionBtn.onclick({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.submitCalls, 1, 'clicking manual auto-login button must submit cleanly');
});

test('auth-blocked state still exposes a persistent manual auto-login trigger button', async () => {
  const sessionStore = new Map();
  sessionStore.set('nju_auth_submit_guard_v1', JSON.stringify({
    username: '201250001',
    count: 2,
    lastAt: Date.now()
  }));
  const harness = createDomSandbox({ sessionStore });
  harness.runCommon();
  harness.runFast();
  harness.runController();
  await harness.sandbox.NjuAuthLoginFastPath.getResult();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.submitCalls, 0);

  const notice = harness.documentRef.getElementById('nju-captcha-status-notice');
  const actionBtn = notice.querySelector('[data-nju-captcha-status-action]');
  assert.ok(actionBtn && actionBtn.textContent === '立即自动登录', 'paused loop-guard notice must still provide an auto-login button');
  actionBtn.onclick({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.submitCalls, 1, 'manual trigger must clear guard and submit');
});

test('post-login authserver page clears submit guard and detects logout buttons accurately', () => {
  const sessionStore = new Map();
  sessionStore.set('nju_auth_submit_guard_v1', JSON.stringify({
    username: '201250001',
    count: 2,
    lastAt: Date.now()
  }));
  const harness = createDomSandbox({
    pathname: '/authserver/index.do',
    sessionStore
  });
  harness.runCommon();
  harness.runFast();
  assert.equal(sessionStore.has('nju_auth_submit_guard_v1'), false, 'post-login page must clear stale submit guard');

  const common = harness.sandbox.NjuAuthCommon;
  assert.equal(common.isLogoutControlElement({ textContent: '安全退出', getAttribute: () => null }), true);
  assert.equal(common.isLogoutControlElement({ textContent: '', getAttribute: k => (k === 'href' ? '/authserver/logout' : null) }), true);
  assert.equal(common.isLogoutControlElement({ textContent: '登录', getAttribute: () => null }), false);
});

test('peer-completed reload is strictly one-shot and never loops', async () => {
  let reloads = 0;
  const sessionStore = new Map();
  sessionStore.set('nju_auth_peer_reload_v1', String(Date.now()));
  const harness = createDomSandbox({
    sessionStore,
    runtimeHandler: async msg => {
      if (msg?.action === 'acquireAuthTabLease') return { ok: true, acquired: false, peerCompleted: true };
      return { ok: false };
    }
  });
  harness.sandbox.location.reload = () => { reloads += 1; };
  harness.runCommon();
  harness.runFast();
  await harness.sandbox.NjuAuthLoginFastPath.getResult();
  assert.equal(reloads, 0, 'tab that already reloaded for peer completion must never enter a reload loop');
});
