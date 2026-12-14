'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const vm = require('node:vm');

const fastSource = readFileSync(resolve(__dirname, '..', 'auth-login-fast.js'), 'utf8');
const controllerSource = readFileSync(resolve(__dirname, '..', 'auth-form-controller.js'), 'utf8');

function createDomSandbox({
  pathname = '/authserver/login',
  settings = {
    nju_enabled: true,
    nju_auto_click: true,
    nju_user: '201250001',
    nju_pass: 'secret-pass'
  },
  errorText = '',
  sliderSolve = async () => ({ ok: true, match: { moveLength: 100, confidence: 0.9, margin: 0.3 } }),
  checkNeedsCaptcha = async () => ({ ok: true, status: 200, json: async () => ({ isNeed: false }) }),
  sessionStore = new Map()
} = {}) {
  const attrs = new Map();
  const styles = new Map();
  const appendedHead = [];
  const appendedBody = [];
  const timers = [];
  let submitCalls = 0;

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
      setAttribute() {},
      append(...nodes) { this.children.push(...nodes); },
      appendChild(node) { this.children.push(node); return node; },
      querySelector(sel) {
        if (sel === '[data-nju-captcha-status-icon]') return this.children[0];
        if (sel === '[data-nju-captcha-status-text]') return this.children[1];
        return null;
      }
    };
    return el;
  };

  const documentRef = {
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
    addEventListener() {}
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

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    Date,
    Error,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Promise,
    JSON,
    URL,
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
    location: { origin: 'https://authserver.nju.edu.cn', pathname },
    sessionStorage: sessionStorageRef,
    fetch: checkNeedsCaptcha,
    chrome: {
      storage: {
        local: {
          get: async () => ({ ...settings })
        }
      },
      runtime: {
        sendMessage: async () => ({ ok: false })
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
    attrs,
    styles,
    timers,
    sessionStore,
    get submitCalls() { return submitCalls; },
    runFast() {
      vm.runInContext(fastSource, sandbox, { filename: 'auth-login-fast.js' });
    },
    runController() {
      vm.runInContext(controllerSource, sandbox, { filename: 'auth-form-controller.js' });
    }
  };
}

test('auth-login-fast unlocks the form shield when slider runtime throws', async () => {
  const harness = createDomSandbox({
    checkNeedsCaptcha: async () => ({ ok: true, status: 200, json: async () => ({ isNeed: true }) }),
    sliderSolve: async () => { throw new Error('network boom'); }
  });
  harness.runFast();
  const outcome = await harness.sandbox.NjuAuthLoginFastPath.getResult();
  assert.equal(outcome.kind, 'error');
  assert.equal(harness.attrs.has('data-nju-ai-status'), false, 'error path must unlock form shield');
});

test('auth-login-fast escapes CSS message safely and applies a bounded lease', async () => {
  const harness = createDomSandbox({
    checkNeedsCaptcha: async () => ({ ok: true, status: 200, json: async () => ({ isNeed: false }) })
  });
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
  harness.runFast();
  harness.runController();
  const outcome = await harness.sandbox.NjuAuthLoginFastPath.getResult();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(outcome.kind, 'auth-blocked');
  assert.equal(harness.submitCalls, 0, 'must trip circuit breaker after repeated rapid attempts');
});
