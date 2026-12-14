'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const taskModel = require('../grab-task-model.js');
const { createGrabConfigStore } = require('../grab-config-store.js');

test('serializes concurrent addTarget mutations without losing either target', async () => {
  const backing = {};
  let reads = 0;
  const store = createGrabConfigStore({
    async readStorage() {
      reads += 1;
      // 模拟异步存储延迟，若无串行队列两个并发写入会互相覆盖。
      await new Promise(resolve => setTimeout(resolve, 10));
      return structuredClone(backing);
    },
    async writeStorage(payload) {
      await new Promise(resolve => setTimeout(resolve, 10));
      Object.assign(backing, structuredClone(payload));
    }
  });

  const targetA = taskModel.normalizeTarget({
    name: '课程甲',
    electiveBatchId: 'BATCH-1',
    teachingClassType: 'ZY',
    teachingClassId: 'class-a'
  });
  const targetB = taskModel.normalizeTarget({
    name: '课程乙',
    electiveBatchId: 'BATCH-1',
    teachingClassType: 'SC',
    teachingClassId: 'class-b'
  });

  const [resA, resB] = await Promise.all([
    store.mutate({ op: 'addTarget', target: targetA }),
    store.mutate({ op: 'addTarget', target: targetB })
  ]);

  assert.equal(resA.ok, true);
  assert.equal(resB.ok, true);
  assert.equal(reads, 2);
  const saved = backing[taskModel.STORAGE_KEY];
  assert.equal(saved.targets.length, 2, 'concurrent addTarget must retain both targets');
  assert.deepEqual(saved.targets.map(t => t.teachingClassId), ['class-a', 'class-b']);
});

test('supports atomic setInterval, removeTarget, and clearAll without resurrecting legacy targets', async () => {
  const backing = { nju_grab_courses: '旧关键词课', nju_grab_interval: '5000' };
  const store = createGrabConfigStore({
    async readStorage() { return structuredClone(backing); },
    async writeStorage(payload) { Object.assign(backing, structuredClone(payload)); }
  });

  const setInt = await store.mutate({ op: 'setInterval', intervalMs: 2000 });
  assert.equal(setInt.ok, true);
  assert.equal(setInt.config.intervalMs, 2000);
  assert.equal(setInt.config.targets.length, 1);

  const cleared = await store.mutate({ op: 'clearAll' });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.config.targets.length, 0);
  assert.equal(backing.nju_grab_courses, '');

  const normalizedAfterClear = taskModel.normalizeTaskConfig(backing[taskModel.STORAGE_KEY], {
    legacyCourseText: backing.nju_grab_courses
  });
  assert.equal(normalizedAfterClear.targets.length, 0);
});
