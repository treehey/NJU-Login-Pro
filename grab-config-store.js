// Service Worker 单写者课程配置协调器：串行化来自 Popup 与多选课标签页的并发读-改-写请求，消除覆盖竞态。
(function initNjuGrabConfigStore(global) {
  'use strict';

  const taskModel = global.NjuGrabTaskModel
    || (typeof require === 'function' ? require('./grab-task-model.js') : null);

  const ACTION_MUTATE = 'grabTaskConfigMutate';
  const TASK_CONFIG_KEY = taskModel?.STORAGE_KEY || 'nju_grab_task_v1';
  const LEGACY_COURSES_KEY = 'nju_grab_courses';
  const LEGACY_INTERVAL_KEY = 'nju_grab_interval';
  const PUBLIC_FAVORITE_TIP_SEEN_KEY = 'nju_grab_public_favorite_tip_seen';
  const READ_KEYS = Object.freeze([
    TASK_CONFIG_KEY,
    LEGACY_COURSES_KEY,
    LEGACY_INTERVAL_KEY,
    PUBLIC_FAVORITE_TIP_SEEN_KEY
  ]);

  function applyMutation(stored, command) {
    const current = taskModel.normalizeTaskConfig(stored?.[TASK_CONFIG_KEY], {
      legacyCourseText: stored?.[LEGACY_COURSES_KEY],
      intervalMs: stored?.[LEGACY_INTERVAL_KEY]
    });
    const op = String(command?.op || '');
    let next = current;
    const extraWrites = {};
    let changed = false;

    if (op === 'addTarget') {
      const target = taskModel.normalizeTarget(command.target);
      if (!target) return { ok: false, code: 'INVALID_TARGET', config: current };
      const existed = current.targets.some(item => item.targetId === target.targetId);
      next = existed ? current : taskModel.addTargetToTaskConfig(current, target);
      changed = !existed;
      if (command.markPublicFavoriteTipSeen === true && !stored?.[PUBLIC_FAVORITE_TIP_SEEN_KEY]) {
        extraWrites[PUBLIC_FAVORITE_TIP_SEEN_KEY] = true;
      }
      return { ok: true, changed, existed, config: next, extraWrites };
    }

    if (op === 'removeTarget') {
      const targetId = String(command.targetId || '').trim();
      if (!targetId) return { ok: false, code: 'INVALID_TARGET', config: current };
      const existed = current.targets.some(item => item.targetId === targetId);
      next = existed ? taskModel.removeTargetFromTaskConfig(current, targetId) : current;
      changed = existed;
      return { ok: true, changed, removed: existed, config: next, extraWrites };
    }

    if (op === 'clearAll') {
      next = taskModel.clearTaskConfig(current);
      changed = current.targets.length > 0 || Boolean(stored?.[LEGACY_COURSES_KEY]);
      return { ok: true, changed, config: next, extraWrites };
    }

    if (op === 'setInterval') {
      const normalizedInterval = taskModel.normalizeTaskConfig({
        ...current,
        intervalMs: command.intervalMs,
        updatedAt: Date.now()
      });
      changed = normalizedInterval.intervalMs !== current.intervalMs;
      return { ok: true, changed: true, config: normalizedInterval, extraWrites };
    }

    if (op === 'replaceConfig') {
      next = taskModel.normalizeTaskConfig(command.config, {
        intervalMs: command.config?.intervalMs ?? current.intervalMs
      });
      next = { ...next, updatedAt: Date.now() };
      return { ok: true, changed: true, config: next, extraWrites };
    }

    return { ok: false, code: 'UNKNOWN_OP', config: current };
  }

  function createGrabConfigStore(deps) {
    if (typeof deps?.readStorage !== 'function' || typeof deps?.writeStorage !== 'function') {
      throw new TypeError('GrabConfigStore requires readStorage() and writeStorage()');
    }
    let operationQueue = Promise.resolve();

    function enqueue(operation) {
      const result = operationQueue.then(operation, operation);
      operationQueue = result.catch(() => {});
      return result;
    }

    function mutate(command) {
      return enqueue(async () => {
        const stored = await deps.readStorage(READ_KEYS);
        const outcome = applyMutation(stored || {}, command);
        if (!outcome.ok) return outcome;
        const shouldWrite = outcome.changed || Object.keys(outcome.extraWrites || {}).length > 0;
        if (shouldWrite) {
          const payload = {
            [TASK_CONFIG_KEY]: outcome.config,
            [LEGACY_COURSES_KEY]: taskModel.keywordTextFromTargets(outcome.config.targets),
            [LEGACY_INTERVAL_KEY]: String(outcome.config.intervalMs),
            ...(outcome.extraWrites || {})
          };
          await deps.writeStorage(payload);
        }
        return {
          ok: true,
          changed: outcome.changed,
          existed: outcome.existed,
          removed: outcome.removed,
          config: outcome.config
        };
      });
    }

    return Object.freeze({ mutate });
  }

  // 客户端辅助方法：优先通过 Service Worker 单写者队列原子执行；测试或无 SW 环境下按 storageArea 隔离回退本地串行队列。
  const localFallbackStores = new WeakMap();
  function getLocalFallbackStore(storageArea) {
    if (!storageArea || typeof storageArea.get !== 'function' || typeof storageArea.set !== 'function') return null;
    let store = localFallbackStores.get(storageArea);
    if (!store) {
      store = createGrabConfigStore({
        readStorage: keys => storageArea.get(keys),
        writeStorage: payload => storageArea.set(payload)
      });
      localFallbackStores.set(storageArea, store);
    }
    return store;
  }

  async function mutateViaRuntime(command, options = {}) {
    const runtime = options.runtime || global.chrome?.runtime;
    const storageArea = options.storageArea || global.chrome?.storage?.local;
    if (runtime?.sendMessage && options.preferRuntime !== false) {
      try {
        const response = await runtime.sendMessage({ action: ACTION_MUTATE, ...command });
        if (response && typeof response === 'object' && typeof response.ok === 'boolean') {
          return response;
        }
      } catch {
        // 离线单测或 SW 暂不可达时平滑回退到本机串行存储。
      }
    }
    const fallback = getLocalFallbackStore(storageArea);
    if (!fallback) return { ok: false, code: 'STORAGE_UNAVAILABLE', message: '本地存储不可用' };
    return fallback.mutate(command);
  }

  const exported = Object.freeze({
    ACTION_MUTATE,
    TASK_CONFIG_KEY,
    READ_KEYS,
    applyMutation,
    createGrabConfigStore,
    mutateViaRuntime
  });

  global.NjuGrabConfigStore = exported;
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;

  // 仅在 Service Worker 上下文（存在 importScripts）注册全局单写者监听。
  if (typeof global.importScripts !== 'function' || !global.chrome?.runtime?.onMessage || !global.chrome?.storage?.local) {
    return;
  }

  const chromeApi = global.chrome;
  const swStore = createGrabConfigStore({
    readStorage: keys => chromeApi.storage.local.get(keys),
    writeStorage: payload => chromeApi.storage.local.set(payload)
  });

  function isTrustedMutator(sender) {
    if (!sender) return false;
    if (!sender.tab && sender.id === chromeApi.runtime.id) return true;
    try {
      return Number.isInteger(sender.tab?.id)
        && new URL(sender.url).origin === 'https://xk.nju.edu.cn';
    } catch {
      return false;
    }
  }

  chromeApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.action !== ACTION_MUTATE) return undefined;
    if (!isTrustedMutator(sender)) {
      sendResponse({ ok: false, code: 'UNAUTHORIZED', error: '仅扩展面板或选课页面可修改课程配置' });
      return undefined;
    }
    swStore.mutate(message)
      .then(result => sendResponse(result))
      .catch(error => sendResponse({ ok: false, code: 'SAVE_FAILED', message: error?.message || '保存失败' }));
    return true;
  });
})(typeof globalThis !== 'undefined' ? globalThis : self);
