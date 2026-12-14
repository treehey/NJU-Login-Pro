'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const grabConstants = require('../grab-constants.js');
const grabTimer = require('../grab-timer.js');
const taskModel = require('../grab-task-model.js');
const grabEngineModule = require('../grab-engine.js');
const { createCourseProvider } = require('../grab-course-provider.js');

test('grab-constants normalizes scopes, legacy aliases, labels, and navigation paths', () => {
  assert.equal(grabConstants.normalizeCourseScope(' tct4 '), 'GG02');
  assert.equal(grabConstants.courseScopeLabel('TCT3'), '公选课');
  assert.deepEqual(grabConstants.courseScopeNavigationPath('GG01'), ['GG', 'GG01']);
  assert.deepEqual(grabConstants.courseScopeNavigationPath('SC'), ['SC']);
  assert.equal(grabConstants.isPublicCourseScope('TCT4'), true);
  assert.equal(grabConstants.isPublicCourseScope('SC'), false);
});

test('background-safe timer uses Dedicated Worker when available and degrades cleanly on error', () => {
  const posted = [];
  let terminated = false;
  let workerInstance = null;
  class FakeWorker {
    constructor() { workerInstance = this; }
    postMessage(msg) { posted.push(msg); }
    terminate() { terminated = true; }
  }
  const timer = grabTimer.createBackgroundSafeTimer({
    Worker: FakeWorker,
    Blob: class FakeBlob { constructor(parts) { this.parts = parts; } },
    URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} }
  });

  let fired = 0;
  const id = timer.setTimer(() => { fired += 1; }, 1500);
  assert.equal(timer.isWorkerActive(), true);
  assert.deepEqual(posted[0], { type: 'set', id, delay: 1500 });

  workerInstance.onmessage({ data: { type: 'fire', id } });
  assert.equal(fired, 1);

  const id2 = timer.setTimer(() => { fired += 1; }, 2000);
  timer.clearTimer(id2);
  assert.deepEqual(posted[2], { type: 'clear', id: id2 });

  timer.destroy();
  assert.equal(terminated, true);
});

test('background-safe timer falls back to setTimeout when Worker is unavailable', () => {
  const scheduled = [];
  const cleared = [];
  const timer = grabTimer.createBackgroundSafeTimer({
    Worker: undefined,
    setTimeout(fn, delay) {
      scheduled.push({ fn, delay });
      return scheduled.length;
    },
    clearTimeout(handle) { cleared.push(handle); }
  });

  let ran = false;
  const id = timer.setTimer(() => { ran = true; }, 300);
  assert.equal(timer.isWorkerActive(), false);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delay, 300);
  scheduled[0].fn();
  assert.equal(ran, true);

  const id2 = timer.setTimer(() => {}, 500);
  timer.clearTimer(id2);
  assert.deepEqual(cleared, [2]);
});

test('course provider emits structured deferredReason/requiredScope and nextEligibleAt for public cooldown', async () => {
  let currentTime = 10000;
  const targets = taskModel.normalizeTargets([
    { name: '公选甲', teachingClassId: 'pub-1', teachingClassType: 'GG01', queryScope: 'GG01' },
    { name: '公选乙', teachingClassId: 'pub-2', teachingClassType: 'GG01', queryScope: 'GG01' },
    { name: '公选丙', teachingClassId: 'pub-3', teachingClassType: 'GG01', queryScope: 'GG01' },
    { name: '公选丁', teachingClassId: 'pub-4', teachingClassType: 'GG01', queryScope: 'GG01' }
  ]);
  const provider = createCourseProvider({
    taskModel,
    candidateStatus: grabEngineModule.CANDIDATE_STATUS,
    now: () => currentTime,
    queryClient: {
      query: async searches => searches.map(s => ({ searchId: s.searchId, queryScope: 'GG01', candidates: [] }))
    },
    scanDom: async () => new Map()
  });

  const first = await provider.scan(targets, { runId: 'pub-cooldown' });
  assert.equal(first.get(targets[3].targetId)[0].deferredReason, grabConstants.DEFERRED_REASON.PUBLIC_BATCH_ROTATION);

  // 200ms 后全部公共课仍在冷却窗口内，应透传 nextEligibleAt 避免引擎空转。
  currentTime += 200;
  const second = await provider.scan(targets, { runId: 'pub-cooldown' });
  assert.equal(second.diagnostics.queriedTargetCount, 0);
  assert.equal(second.diagnostics.nextEligibleAt, 11000);
  assert.equal(second.get(targets[0].targetId)[0].deferredReason, grabConstants.DEFERRED_REASON.PUBLIC_COOLDOWN);
});

test('GrabEngine aligns nextRunAt to diagnostics.nextEligibleAt and records structured deferredReason', async () => {
  let currentTime = 10000;
  const scheduled = [];
  const events = [];
  const [target] = taskModel.normalizeTargets([
    { name: '跨分类课', teachingClassId: 'cls-sc', queryScope: 'SC', teachingClassType: 'SC' }
  ]);

  const engine = grabEngineModule.createGrabEngine({
    now: () => currentTime,
    setTimer(fn, delay) {
      scheduled.push({ fn, delay });
      return scheduled.length;
    },
    clearTimer() {},
    onEvent(evt) { events.push(evt); },
    adapter: {
      async scan(targets) {
        const map = new Map([[targets[0].targetId, [{
          id: `deferred:${targets[0].targetId}`,
          teachingClassId: 'cls-sc',
          status: grabEngineModule.CANDIDATE_STATUS.DEFERRED,
          label: '在收藏课程分类发现余量，等待进入该分类完成提交',
          deferredReason: grabConstants.DEFERRED_REASON.SCOPE_MISMATCH,
          requiredScope: 'SC'
        }]]]);
        Object.defineProperty(map, 'diagnostics', {
          value: {
            mode: 'NETWORK',
            queriedTargetCount: 0,
            deferredTargetCount: 1,
            materializedQueryCount: 0,
            candidateCount: 0,
            nextEligibleAt: currentTime + 900
          }
        });
        return map;
      },
      async attempt() {
        return { outcome: grabEngineModule.OUTCOME.FULL };
      }
    }
  });

  engine.start({ targets: [target], intervalMs: 200 }, 200);
  await new Promise(resolve => setImmediate(resolve));
  const snap = engine.getSnapshot();
  assert.equal(snap.targetStates[target.targetId].deferredReason, 'SCOPE_MISMATCH');
  assert.equal(snap.targetStates[target.targetId].requiredScope, 'SC');
  assert.equal(scheduled[0].delay, 900, 'next round delay must align to provider nextEligibleAt');
  assert.equal(events.some(e => e.type === 'REMOTE_SLOT_FOUND' && e.requiredScope === 'SC'), true);
  engine.stop('test-done');
});
