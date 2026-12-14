// 选课页原生课程分类标签导航与高亮模块。
(function initNjuGrabScopeNavigator(global) {
  'use strict';

  const constants = global.NjuGrabConstants
    || (typeof require === 'function' ? require('./grab-constants.js') : null);

  function normalizeScope(scope) {
    if (constants?.normalizeCourseScope) return constants.normalizeCourseScope(scope);
    return String(scope || '').trim().toUpperCase();
  }

  function scopeLabel(scope) {
    if (constants?.courseScopeLabel) return constants.courseScopeLabel(scope, '对应分类');
    return normalizeScope(scope) || '对应分类';
  }

  function scopeNavigationPath(scope) {
    if (constants?.courseScopeNavigationPath) return constants.courseScopeNavigationPath(scope);
    const normalized = normalizeScope(scope);
    return normalized ? [normalized] : [];
  }

  function defaultSleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function findCourseTabElement(scope, doc = global.document) {
    const normalizedScope = normalizeScope(scope);
    if (!normalizedScope || !doc?.querySelectorAll) return null;
    const displayScope = scopeLabel(normalizedScope);
    const isVisible = el => Boolean(el && (el.offsetWidth || el.offsetHeight || el.getClientRects?.().length));
    const tabs = [...doc.querySelectorAll('a, button, li, [role="tab"], [data-teachingclasstype], .cv-tab, .nav-item, .el-tabs__item, .ant-tabs-tab, .item')]
      .filter(el => !el.closest?.('table, tbody, tr, .course-jxb-container, .course-list, .cv-tbody, .nju-grab-status-panel'));
    const exactScopeTabs = tabs.filter(tab => {
      return isVisible(tab)
        && normalizeScope(tab.getAttribute?.('data-teachingclasstype')) === normalizedScope;
    });
    if (exactScopeTabs.length > 0) return exactScopeTabs[exactScopeTabs.length - 1];
    const targetTabs = tabs.filter(tab => {
      if (!isVisible(tab)) return false;
      const text = (tab.textContent || '').trim();
      return text && (
        text === displayScope
        || text === `我的${displayScope}`
        || (text.includes(displayScope) && text.length < displayScope.length + 6)
      );
    });
    return targetTabs.length > 0 ? targetTabs[targetTabs.length - 1] : null;
  }

  function activateCourseTabElement(element, isActive = () => true, win = global.window) {
    if (!element) return false;
    if (typeof element.dispatchEvent === 'function' && typeof global.MouseEvent === 'function') {
      const PointerEventCtor = typeof global.PointerEvent === 'function' ? global.PointerEvent : null;
      const events = [
        ['pointerdown', PointerEventCtor],
        ['mousedown', global.MouseEvent],
        ['pointerup', PointerEventCtor],
        ['mouseup', global.MouseEvent],
        ['click', global.MouseEvent]
      ];
      for (const [eventName, Ctor] of events) {
        if (!isActive()) return false;
        if (!Ctor) continue;
        element.dispatchEvent(new Ctor(eventName, { bubbles: true, cancelable: true, view: win }));
      }
      return true;
    }
    if (!isActive()) return false;
    if (typeof element.click === 'function') {
      element.click();
      return true;
    }
    return false;
  }

  async function waitForCourseTab(scope, attempts = 8, isActive = () => true, deps = {}) {
    const sleepFn = deps.sleep || defaultSleep;
    const doc = deps.document || global.document;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (!isActive()) return null;
      const tab = findCourseTabElement(scope, doc);
      if (tab) return tab;
      await sleepFn(250);
      if (!isActive()) return null;
    }
    return null;
  }

  async function jumpToCourseTab(scope, options = {}) {
    const normalizedScope = normalizeScope(scope);
    const isActive = typeof options.isActive === 'function' ? options.isActive : () => true;
    const sleepFn = options.sleep || defaultSleep;
    const doc = options.document || global.document;
    const onNotFound = typeof options.onNotFound === 'function' ? options.onNotFound : null;

    if (!isActive()) return false;
    const directTab = findCourseTabElement(normalizedScope, doc);
    if (directTab) return activateCourseTabElement(directTab, isActive);

    const path = scopeNavigationPath(normalizedScope);
    for (const step of path) {
      if (!isActive()) return false;
      const targetTab = await waitForCourseTab(step, step === normalizedScope ? 8 : 2, isActive, {
        sleep: sleepFn,
        document: doc
      });
      if (!targetTab || !activateCourseTabElement(targetTab, isActive)) {
        if (!isActive()) return false;
        if (onNotFound) {
          onNotFound(`未在屏幕上找到可见的“${scopeLabel(normalizedScope)}”切换按钮，请手动点击对应的选课标签页。`);
        }
        return false;
      }
      if (step !== normalizedScope) {
        await sleepFn(300);
        if (!isActive()) return false;
      }
    }
    return true;
  }

  function highlightNativeCourseTab(scope, doc = global.document) {
    const targetTab = findCourseTabElement(scope, doc);
    if (targetTab && !targetTab.classList.contains('nju-grab-native-glow')) {
      targetTab.classList.add('nju-grab-native-glow');
    }
  }

  function clearNativeCourseTabHighlights(doc = global.document) {
    doc?.querySelectorAll?.('.nju-grab-native-glow')?.forEach(el => el.classList.remove('nju-grab-native-glow'));
  }

  const exported = Object.freeze({
    findCourseTabElement,
    activateCourseTabElement,
    waitForCourseTab,
    jumpToCourseTab,
    highlightNativeCourseTab,
    clearNativeCourseTabHighlights
  });

  global.NjuGrabScopeNavigator = exported;
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
})(typeof globalThis !== 'undefined' ? globalThis : self);
