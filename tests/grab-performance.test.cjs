'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const vm = require('node:vm');

const root = resolve(__dirname, '..');
const read = name => readFileSync(resolve(root, name), 'utf8');

test('currentElectiveBatchId memoizes studentInfo JSON.parse until raw value changes', () => {
  let parseCount = 0;
  let storedRaw = JSON.stringify({ electiveBatch: { code: 'BATCH-2026-1' } });
  const wrappedJSON = {
    parse(text) {
      parseCount += 1;
      return JSON.parse(text);
    },
    stringify: JSON.stringify
  };

  const sandbox = {
    console, Date, Error, Number, String, Boolean, Object, Array, Set, Map, Promise,
    JSON: wrappedJSON,
    document: { addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], body: {} },
    sessionStorage: { getItem: key => (key === 'studentInfo' ? storedRaw : null) },
    NjuGrabConstants: null,
    NjuGrabEngine: { OUTCOME: { RATE_LIMITED: 'RATE_LIMITED', AUTH_EXPIRED: 'AUTH_EXPIRED' }, CANDIDATE_STATUS: {} },
    NjuGrabTaskModel: {},
    NjuGrabAuthPresentation: {},
    NjuGrabVerificationEngine: { createVerificationEngine: () => ({ evaluate: () => ({}) }) },
    NjuGrabScopeNavigator: {}
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('grab-dom-adapter.js'), sandbox, { filename: 'grab-dom-adapter.js' });

  for (let i = 0; i < 50; i += 1) {
    assert.equal(sandbox.currentElectiveBatchId(), 'BATCH-2026-1');
  }
  assert.equal(parseCount, 1, '50 identical reads should only parse studentInfo JSON once');

  storedRaw = JSON.stringify({ electiveBatch: { code: 'BATCH-2026-2' } });
  assert.equal(sandbox.currentElectiveBatchId(), 'BATCH-2026-2');
  assert.equal(parseCount, 2, 'changing studentInfo must invalidate the cache');
});

test('rowShowsSelected short-circuits on row-level marker without scanning descendant cells', () => {
  let descendantQueries = 0;
  const sandbox = {
    console, Date, Error, Number, String, Boolean, Object, Array, Set, Map, Promise, JSON,
    document: { addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], body: {} },
    sessionStorage: { getItem: () => null },
    NjuGrabConstants: null,
    NjuGrabEngine: { OUTCOME: {}, CANDIDATE_STATUS: {} },
    NjuGrabTaskModel: {},
    NjuGrabAuthPresentation: {},
    NjuGrabVerificationEngine: { createVerificationEngine: () => ({ evaluate: () => ({}) }) },
    NjuGrabScopeNavigator: {}
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('grab-dom-adapter.js'), sandbox, { filename: 'grab-dom-adapter.js' });

  const markedRow = {
    matches: sel => sel.includes('.ischoosed'),
    querySelectorAll() {
      descendantQueries += 1;
      return [];
    }
  };
  assert.equal(sandbox.rowShowsSelected(markedRow), true);
  assert.equal(descendantQueries, 0, 'marked selected row must short-circuit without querying child cells');
});

test('updateGrabTargetButton dirty-check avoids redundant DOM mutations across repeated scans', () => {
  const sandbox = {
    console, Date, Error, Number, String, Boolean, Object, Array, Set, Map, Promise, JSON,
    document: { addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], body: {} },
    window: { addEventListener() {}, innerHeight: 800, innerWidth: 1200 },
    chrome: { storage: { local: { get: async () => ({}) }, onChanged: { addListener() {} } } },
    NjuGrabConstants: null,
    NjuGrabEngine: { OUTCOME: {}, CANDIDATE_STATUS: {} },
    NjuGrabTaskModel: null,
    NjuGrabAuthPresentation: { present: () => null },
    NjuGrabTimer: null,
    grabTaskModel: null,
    grabAuthPresentation: { present: () => null }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('grab-task-model.js'), sandbox, { filename: 'grab-task-model.js' });
  sandbox.grabTaskModel = sandbox.NjuGrabTaskModel;
  vm.runInContext(read('grab-radar-ui.js'), sandbox, { filename: 'grab-radar-ui.js' });

  let ariaWrites = 0;
  let textWrites = 0;
  let currentText = '';
  const classes = new Set();
  const button = {
    dataset: {},
    classList: {
      toggle(name, force) {
        if (force) classes.add(name);
        else classes.delete(name);
      },
      remove(name) { classes.delete(name); },
      contains(name) { return classes.has(name); }
    },
    disabled: false,
    title: '',
    get textContent() { return currentText; },
    set textContent(val) { textWrites += 1; currentText = val; },
    removeAttribute() {},
    setAttribute() { ariaWrites += 1; }
  };

  const target = sandbox.NjuGrabTaskModel.normalizeTarget({
    kind: 'TEACHING_CLASS',
    name: '软件工程',
    electiveBatchId: 'B1',
    teachingClassType: 'ZY',
    teachingClassId: 'TC-100'
  });

  sandbox.updateGrabTargetButton(button, target);
  assert.equal(ariaWrites, 1);
  assert.equal(textWrites, 1);

  // Repeating the exact same decoration pass must perform ZERO DOM writes.
  for (let i = 0; i < 10; i += 1) {
    sandbox.updateGrabTargetButton(button, target);
  }
  assert.equal(ariaWrites, 1, 'unchanged target button must skip repeated setAttribute writes');
  assert.equal(textWrites, 1, 'unchanged target button must skip repeated textContent writes');
});
