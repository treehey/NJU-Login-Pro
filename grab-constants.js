// 选课监控共享常量与课程分类归一化（单一事实源，供任务模型、查询提供器与页面脚本复用）。
(function initNjuGrabConstants(global) {
  'use strict';

  const DEFAULT_MAX_SEARCHES = 12;
  const DEFAULT_MAX_MATERIALIZATIONS = 2;
  const PUBLIC_QUERY_BATCH_SIZE = 3;
  const PUBLIC_QUERY_MIN_INTERVAL_MS = 1000;

  const COURSE_SCOPE_INFO = Object.freeze({
    ZY: Object.freeze({ label: '专业' }),
    GG: Object.freeze({ label: '公共' }),
    GG01: Object.freeze({ label: '公选课', parent: 'GG' }),
    GG02: Object.freeze({ label: '导学/研讨/通识', parent: 'GG' }),
    KZY: Object.freeze({ label: '跨专业' }),
    TX: Object.freeze({ label: '通修' }),
    TY: Object.freeze({ label: '体育' }),
    YD: Object.freeze({ label: '悦读' }),
    SC: Object.freeze({ label: '收藏' }),
    QB: Object.freeze({ label: '课表查询' })
  });

  const COURSE_SCOPE_LABELS = Object.freeze(
    Object.fromEntries(Object.entries(COURSE_SCOPE_INFO).map(([key, info]) => [key, info.label]))
  );

  const LEGACY_COURSE_SCOPE_ALIASES = Object.freeze({
    TCT1: 'ZY',
    TCT2: 'KZY',
    TCT3: 'GG01',
    TCT4: 'GG02',
    TCT5: 'TY'
  });

  const PUBLIC_COURSE_SCOPES = new Set(['GG', 'GG01', 'GG02']);

  // 结构化延后原因，供引擎和 UI 直接消费，不再依赖中文文案子串匹配。
  const DEFERRED_REASON = Object.freeze({
    SCOPE_TEMPLATE_MISSING: 'SCOPE_TEMPLATE_MISSING',
    SCOPE_MISMATCH: 'SCOPE_MISMATCH',
    PUBLIC_COOLDOWN: 'PUBLIC_COOLDOWN',
    PUBLIC_BATCH_ROTATION: 'PUBLIC_BATCH_ROTATION',
    BATCH_ROTATION: 'BATCH_ROTATION'
  });

  function normalizeCourseScope(scope) {
    const normalized = String(scope || '').trim().toUpperCase();
    return LEGACY_COURSE_SCOPE_ALIASES[normalized] || normalized;
  }

  function courseScopeLabel(scope, fallback = '对应') {
    const normalized = normalizeCourseScope(scope);
    return COURSE_SCOPE_LABELS[normalized] || normalized || fallback;
  }

  function courseScopeNavigationPath(scope) {
    const normalized = normalizeCourseScope(scope);
    if (!normalized) return [];
    const parent = COURSE_SCOPE_INFO[normalized]?.parent;
    return parent ? [parent, normalized] : [normalized];
  }

  function isPublicCourseScope(scope) {
    return PUBLIC_COURSE_SCOPES.has(normalizeCourseScope(scope));
  }

  const exported = Object.freeze({
    DEFAULT_MAX_SEARCHES,
    DEFAULT_MAX_MATERIALIZATIONS,
    PUBLIC_QUERY_BATCH_SIZE,
    PUBLIC_QUERY_MIN_INTERVAL_MS,
    COURSE_SCOPE_INFO,
    COURSE_SCOPE_LABELS,
    LEGACY_COURSE_SCOPE_ALIASES,
    PUBLIC_COURSE_SCOPES,
    DEFERRED_REASON,
    normalizeCourseScope,
    courseScopeLabel,
    courseScopeNavigationPath,
    isPublicCourseScope
  });

  global.NjuGrabConstants = exported;
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
})(typeof globalThis !== 'undefined' ? globalThis : self);
