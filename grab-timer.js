// 防后台标签页节流定时器（Dedicated Web Worker）与零依赖 Web Audio 温和提示音。
(function initNjuGrabTimer(global) {
  'use strict';

  const WORKER_SCRIPT = [
    'const timers = new Map();',
    'self.onmessage = function(event) {',
    '  const data = event.data || {};',
    '  if (data.type === "set") {',
    '    if (timers.has(data.id)) clearTimeout(timers.get(data.id));',
    '    const handle = setTimeout(() => {',
    '      timers.delete(data.id);',
    '      self.postMessage({ type: "fire", id: data.id });',
    '    }, Math.max(0, Number(data.delay) || 0));',
    '    timers.set(data.id, handle);',
    '  } else if (data.type === "clear") {',
    '    const handle = timers.get(data.id);',
    '    if (handle !== undefined) {',
    '      clearTimeout(handle);',
    '      timers.delete(data.id);',
    '    }',
    '  }',
    '};'
  ].join('\n');

  function createBackgroundSafeTimer(options = {}) {
    const WorkerCtor = options.Worker || global.Worker;
    const BlobCtor = options.Blob || global.Blob;
    const UrlApi = options.URL || global.URL;
    const fallbackSet = options.setTimeout || (typeof global.setTimeout === 'function' ? global.setTimeout.bind(global) : setTimeout);
    const fallbackClear = options.clearTimeout || (typeof global.clearTimeout === 'function' ? global.clearTimeout.bind(global) : clearTimeout);

    let worker = null;
    let workerUrl = '';
    let workerBroken = false;
    let nextId = 1;
    const callbacks = new Map();
    const fallbackHandles = new Map();

    function ensureWorker() {
      if (worker || workerBroken) return worker;
      if (typeof WorkerCtor !== 'function' || typeof BlobCtor !== 'function' || typeof UrlApi?.createObjectURL !== 'function') {
        workerBroken = true;
        return null;
      }
      try {
        const blob = new BlobCtor([WORKER_SCRIPT], { type: 'application/javascript' });
        workerUrl = UrlApi.createObjectURL(blob);
        worker = new WorkerCtor(workerUrl);
        worker.onmessage = event => {
          const data = event?.data;
          if (data?.type !== 'fire') return;
          const callback = callbacks.get(data.id);
          if (!callback) return;
          callbacks.delete(data.id);
          callback();
        };
        worker.onerror = () => {
          degradeToFallback();
        };
      } catch {
        workerBroken = true;
        cleanupWorkerUrl();
      }
      return worker;
    }

    function cleanupWorkerUrl() {
      if (workerUrl && typeof UrlApi?.revokeObjectURL === 'function') {
        try { UrlApi.revokeObjectURL(workerUrl); } catch {}
      }
      workerUrl = '';
    }

    function degradeToFallback() {
      workerBroken = true;
      if (worker) {
        try { worker.terminate(); } catch {}
        worker = null;
      }
      cleanupWorkerUrl();
      // 将尚未触发的回调立即迁移到主线程定时器兜底，防止调度链断裂。
      const pending = [...callbacks.entries()];
      callbacks.clear();
      for (const [id, fn] of pending) {
        const handle = fallbackSet(() => {
          fallbackHandles.delete(id);
          fn();
        }, 0);
        fallbackHandles.set(id, handle);
      }
    }

    function setTimer(callback, delayMs) {
      if (typeof callback !== 'function') return 0;
      const id = nextId++;
      const delay = Math.max(0, Number(delayMs) || 0);
      const activeWorker = ensureWorker();
      if (activeWorker) {
        callbacks.set(id, callback);
        try {
          activeWorker.postMessage({ type: 'set', id, delay });
          return id;
        } catch {
          callbacks.delete(id);
          degradeToFallback();
        }
      }
      const handle = fallbackSet(() => {
        fallbackHandles.delete(id);
        callback();
      }, delay);
      fallbackHandles.set(id, handle);
      return id;
    }

    function clearTimer(id) {
      if (!id) return;
      if (callbacks.has(id)) {
        callbacks.delete(id);
        try { worker?.postMessage({ type: 'clear', id }); } catch {}
      }
      if (fallbackHandles.has(id)) {
        const handle = fallbackHandles.get(id);
        fallbackHandles.delete(id);
        fallbackClear(handle);
      }
    }

    function destroy() {
      callbacks.clear();
      for (const handle of fallbackHandles.values()) fallbackClear(handle);
      fallbackHandles.clear();
      if (worker) {
        try { worker.terminate(); } catch {}
        worker = null;
      }
      cleanupWorkerUrl();
    }

    function isWorkerActive() {
      return Boolean(worker && !workerBroken);
    }

    return Object.freeze({
      setTimer,
      clearTimer,
      destroy,
      isWorkerActive
    });
  }

  function createAudioNotifier(options = {}) {
    const AudioContextCtor = options.AudioContext || global.AudioContext || global.webkitAudioContext;
    let audioContext = null;

    function playTones(notes) {
      if (typeof AudioContextCtor !== 'function') return false;
      try {
        if (!audioContext || audioContext.state === 'closed') {
          audioContext = new AudioContextCtor();
        }
        if (audioContext.state === 'suspended' && typeof audioContext.resume === 'function') {
          void audioContext.resume().catch(() => {});
        }
        const start = audioContext.currentTime;
        for (const note of notes) {
          const osc = audioContext.createOscillator();
          const gain = audioContext.createGain();
          osc.type = note.type || 'sine';
          osc.frequency.setValueAtTime(note.freq, start + note.offset);
          gain.gain.setValueAtTime(0.0001, start + note.offset);
          gain.gain.exponentialRampToValueAtTime(note.gain ?? 0.08, start + note.offset + 0.02);
          gain.gain.exponentialRampToValueAtTime(0.0001, start + note.offset + note.duration);
          osc.connect(gain);
          gain.connect(audioContext.destination);
          osc.start(start + note.offset);
          osc.stop(start + note.offset + note.duration + 0.02);
        }
        return true;
      } catch {
        return false;
      }
    }

    return Object.freeze({
      playSuccess: () => playTones([
        { freq: 587.33, offset: 0, duration: 0.14, gain: 0.08 },
        { freq: 880.0, offset: 0.13, duration: 0.24, gain: 0.09 }
      ]),
      playAttention: () => playTones([
        { freq: 523.25, offset: 0, duration: 0.14, gain: 0.07, type: 'triangle' },
        { freq: 440.0, offset: 0.18, duration: 0.2, gain: 0.07, type: 'triangle' }
      ])
    });
  }

  const exported = Object.freeze({
    createBackgroundSafeTimer,
    createAudioNotifier
  });

  global.NjuGrabTimer = exported;
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
})(typeof globalThis !== 'undefined' ? globalThis : self);
