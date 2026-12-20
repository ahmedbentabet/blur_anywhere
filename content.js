// ===== Blur Anywhere — Content Script =====
// Supports two blur selection modes:
//   1. Area mode: click-and-drag a screenshot-style rectangle (fixed viewport overlay).
//   2. Element mode: hover and click any HTML element (native CSS filter, scrolls with page).
// Element blurs are saved per HTML selector (site-wide, independent of URL path).
// Area blurs are saved per page URL. Hover to reveal instantly.

(function () {
  if (window.blurAnywhereLoaded) return;
  window.blurAnywhereLoaded = true;

  const STORAGE_KEY = 'blurRegions';
  const ELEMENTS_STORAGE_KEY = 'blurElements';
  const SETTINGS_KEY = 'blurSettings';
  const DEFAULT_SETTINGS = { strength: 8, paused: false, selectModeType: 'area' };

  const BLUR_CLASS = 'blur-rect';
  const SCROLL_OVERLAY_CLASS = 'blur-scroll-overlay';
  const REVEALED_CLASS = 'blur-revealed';
  const HIGHLIGHT_CLASS = 'blur-highlighted';

  const EL_BLUR_CLASS = 'blur-anywhere-el';
  const EL_JUST_ADDED_CLASS = 'blur-el-just-added';
  const EL_HIGHLIGHT_CLASS = 'blur-el-highlighted';
  const PICKING_ROOT_CLASS = 'blur-anywhere-picking';

  const PAUSED_ROOT_CLASS = 'blur-anywhere-paused';
  const STRENGTH_VAR = '--blur-anywhere-strength';
  const MIN_RECT_SIZE = 5;
  const STABLE_ATTRS = ['data-testid', 'data-test', 'data-id', 'aria-label', 'name'];
  const DEBUG = false;

  function dbg(...args) {
    if (DEBUG) console.log('[Blur Anywhere]', ...args);
  }

  let selectMode = false;
  let activeSelectType = 'area'; // 'area' | 'element'
  let overlay = null;
  let lastUrl = location.href;
  let settings = { ...DEFAULT_SETTINGS };

  // Cached active area blur rectangles for O(n) zero-reflow hover hit-testing
  // Entry: { id, type: 'rect', el, left, top, right, bottom, width, height, revealed }
  let activeRects = [];
  let pointerTrackingActive = false;
  let lastPointerX = -1;
  let lastPointerY = -1;
  let highlightedId = null;

  // Active element blurs (site-wide, matched by CSS selector across any URL on this origin)
  // Entry: { id, type: 'element', selector, label, els: Set<Element>, overlays: Map<Element, OverlayEntry> }
  let activeElements = [];
  let scrollOverlayEntries = [];
  let scrollTrackingActive = false;
  let scrollOverlayRafId = 0;
  let pendingObserver = null;
  let pendingObserverTimer = 0;

  // Area selection (screenshot-style) state
  let isSelecting = false;
  let startX = 0;
  let startY = 0;
  let selectionRect = null;
  let selectionSizeEl = null;
  let lastRect = null;
  let dragRafId = 0;
  let pendingDragX = 0;
  let pendingDragY = 0;

  // Element picker state
  let elementBanner = null;
  let elementHighlight = null;
  let elementLabelEl = null;
  let hoveredEl = null;
  let hoveredChildStack = [];
  let pickRafId = 0;
  let pickMoveRafId = 0;
  let pendingPickX = 0;
  let pendingPickY = 0;

  const SVG_INTERNAL_TAGS = new Set([
    'path', 'circle', 'rect', 'line', 'polygon', 'polyline', 'ellipse',
    'g', 'use', 'defs', 'clippath', 'lineargradient', 'radialgradient', 'stop', 'tspan',
  ]);

  /* ---------- utilities ---------- */

  function cssEscape(value) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(value);
    }
    return String(value).replace(/([^\w-])/g, '\\$1');
  }

  function isValidPickTarget(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el === document.documentElement || el === document.body) return false;
    if (
      el.id === 'blur-selector-overlay' ||
      el.id === 'blur-selection-rect' ||
      el.id === 'blur-element-banner' ||
      el.id === 'blur-element-highlight' ||
      (el.classList && (el.classList.contains(BLUR_CLASS) || el.classList.contains(SCROLL_OVERLAY_CLASS)))
    ) {
      return false;
    }
    if (
      el.closest &&
      (el.closest('#blur-element-banner') ||
        el.closest('#blur-element-highlight') ||
        el.closest('#blur-selector-overlay'))
    ) {
      return false;
    }
    return true;
  }

  function isSvgInternal(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    return SVG_INTERNAL_TAGS.has(tag) && !(el.tagName === 'svg' || el.tagName === 'SVG');
  }

  function isVisibleElement(el) {
    if (typeof getComputedStyle !== 'function') return true;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
    if (cs.display === 'none') return false;
    if (cs.opacity === '0' && (!el.children || el.children.length === 0)) return false;
    return true;
  }

  function isDisplayContents(el) {
    if (typeof getComputedStyle !== 'function') return false;
    return getComputedStyle(el).display === 'contents';
  }

  function normalizePickTarget(el) {
    if (!el) return null;
    if (isSvgInternal(el) && el.closest) {
      const svg = el.closest('svg');
      if (svg && isValidPickTarget(svg)) return svg;
    }
    return el;
  }

  function findSmallestElementAt(x, y) {
    // 1. Gather all stacked elements at (x, y) — sees right behind transparent overlays
    let rawStack = [];
    if (typeof document.elementsFromPoint === 'function') {
      rawStack = document.elementsFromPoint(x, y);
    } else if (typeof document.elementFromPoint === 'function') {
      const single = document.elementFromPoint(x, y);
      if (single) rawStack = [single];
    }

    // Drill into open Shadow DOM hosts when present
    const expanded = [];
    const seen = new Set();
    const queue = rawStack.slice();
    while (queue.length > 0) {
      const el = queue.shift();
      if (!el || seen.has(el)) continue;
      seen.add(el);
      expanded.push(el);
      if (el.shadowRoot && typeof el.shadowRoot.elementsFromPoint === 'function') {
        const inner = el.shadowRoot.elementsFromPoint(x, y);
        for (let i = 0; i < inner.length; i++) {
          if (!seen.has(inner[i])) queue.unshift(inner[i]);
        }
      }
    }

    const candidates = [];
    for (let i = 0; i < expanded.length; i++) {
      const el = normalizePickTarget(expanded[i]);
      if (!isValidPickTarget(el)) continue;
      if (candidates.indexOf(el) === -1) candidates.push(el);
    }

    if (candidates.length === 0) return null;

    let best = null;
    let bestArea = Infinity;

    function consider(el) {
      if (!isValidPickTarget(el)) return;
      if (isSvgInternal(el)) return;
      if (!isVisibleElement(el)) return;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return;
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) return;
      const area = r.width * r.height;
      if (area < bestArea || (area === bestArea && best && best.contains && best.contains(el))) {
        best = el;
        bestArea = area;
      }
    }

    // 2. Check all candidates directly from elementsFromPoint
    for (let i = 0; i < candidates.length; i++) {
      consider(candidates[i]);
    }

    // 3. Also walk descendants of the top candidates to catch pointer-events: none
    //    small elements (icons, badges, labels, spans) and items under overlays
    const visited = new Set();
    function walkDescendants(root, depth) {
      if (depth > 10 || visited.has(root)) return;
      visited.add(root);
      if (!isValidPickTarget(root) || isSvgInternal(root)) return;

      const r = root.getBoundingClientRect();
      const contents = r.width < 1 && r.height < 1 && root.children && root.children.length > 0 && isDisplayContents(root);
      if (!contents) {
        if (r.width < 1 || r.height < 1) return;
        if (x < r.left || x > r.right || y < r.top || y > r.bottom) return;
        consider(root);
      }

      const tag = root.tagName ? root.tagName.toLowerCase() : '';
      if (tag === 'svg') return;

      const kids = root.children;
      if (!kids || kids.length === 0) return;
      for (let i = 0; i < kids.length; i++) {
        walkDescendants(kids[i], depth + 1);
      }
    }

    const inspectCount = Math.min(candidates.length, 5);
    for (let i = 0; i < inspectCount; i++) {
      const root = candidates[i];
      const r = root.getBoundingClientRect();
      const isViewportCover = r.width > window.innerWidth * 0.9 && r.height > window.innerHeight * 0.9;
      if (isViewportCover && i > 0) continue;
      walkDescendants(root, 0);
    }

    return best || candidates[0];
  }

  function isDynamicClass(cls) {
    if (!cls || cls.length > 32) return true;
    if (
      cls.startsWith('blur-anywhere-') ||
      cls.startsWith('blur-el-') ||
      cls === BLUR_CLASS ||
      cls === SCROLL_OVERLAY_CLASS
    ) {
      return true;
    }
    if (/[:/\[\]!]/.test(cls)) return true;
    return false;
  }

  function isUniqueSelector(selector, target) {
    try {
      const matches = document.querySelectorAll(selector);
      return matches.length === 1 && matches[0] === target;
    } catch {
      return false;
    }
  }

  function buildElementLabel(el) {
    const tag = el.tagName.toLowerCase();
    if (el.id && !el.id.startsWith('blur-rect-')) {
      return `${tag}#${el.id}`;
    }
    const classes = Array.from(el.classList || []).filter((c) => !isDynamicClass(c));
    if (classes.length > 0) {
      return `${tag}.${classes.slice(0, 2).join('.')}`;
    }
    return tag;
  }

  function buildSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    const tag = el.tagName.toLowerCase();

    // 1. Unique ID
    if (el.id && !el.id.startsWith('blur-rect-')) {
      const idSel = '#' + cssEscape(el.id);
      if (isUniqueSelector(idSel, el)) return idSel;
    }

    // 2. Unique stable attribute
    for (let i = 0; i < STABLE_ATTRS.length; i++) {
      const attr = STABLE_ATTRS[i];
      const val = el.getAttribute && el.getAttribute(attr);
      if (val && val.length <= 60 && !val.includes('"')) {
        const attrSel = `${tag}[${attr}="${val}"]`;
        if (isUniqueSelector(attrSel, el)) return attrSel;
      }
    }

    // 3. Walk up building the shortest unique path
    const parts = [];
    let current = el;
    let depth = 0;

    while (current && current.nodeType === 1 && current !== document.body && current !== document.documentElement && depth < 10) {
      const curTag = current.tagName.toLowerCase();
      let part = curTag;

      if (current.id && !current.id.startsWith('blur-rect-')) {
        const idSel = '#' + cssEscape(current.id);
        if (isUniqueSelector(idSel, current)) {
          parts.unshift(idSel);
          const candidate = parts.join(' > ');
          if (isUniqueSelector(candidate, el)) return candidate;
          break;
        }
      }

      const cleanClasses = Array.from(current.classList || [])
        .filter((c) => !isDynamicClass(c))
        .slice(0, 2);
      if (cleanClasses.length > 0) {
        part += cleanClasses.map((c) => '.' + cssEscape(c)).join('');
      }

      const parent = current.parentElement;
      if (parent) {
        const sameTagSiblings = Array.from(parent.children || []).filter(
          (child) => child.tagName === current.tagName
        );
        if (sameTagSiblings.length > 1) {
          const idx = sameTagSiblings.indexOf(current) + 1;
          part += `:nth-of-type(${idx})`;
        }
      }

      parts.unshift(part);
      const candidate = parts.join(' > ');
      if (isUniqueSelector(candidate, el)) return candidate;

      current = parent;
      depth++;
    }

    return parts.join(' > ');
  }

  /* ---------- storage ---------- */

  function getLocationKey() {
    return location.origin + location.pathname;
  }

  function getOriginKey() {
    return location.origin;
  }

  async function getRegions() {
    const d = await chrome.storage.local.get(STORAGE_KEY);
    return d[STORAGE_KEY] || {};
  }

  async function setRegions(regions) {
    await chrome.storage.local.set({ [STORAGE_KEY]: regions });
  }

  async function getElementMap() {
    const d = await chrome.storage.local.get(ELEMENTS_STORAGE_KEY);
    return d[ELEMENTS_STORAGE_KEY] || {};
  }

  async function setElementMap(map) {
    await chrome.storage.local.set({ [ELEMENTS_STORAGE_KEY]: map });
  }

  async function migrateLegacyElementBlurs() {
    const origin = getOriginKey();
    const d = await chrome.storage.local.get([STORAGE_KEY, ELEMENTS_STORAGE_KEY]);
    const regions = d[STORAGE_KEY] || {};
    const elementMap = d[ELEMENTS_STORAGE_KEY] || {};
    const existingEls = Array.isArray(elementMap[origin]) ? elementMap[origin].slice() : [];
    const seenSelectors = new Set(existingEls.map((e) => e.selector));

    let regionsChanged = false;
    let elementsChanged = false;

    for (const key of Object.keys(regions)) {
      if (key !== origin && !key.startsWith(origin + '/')) continue;
      const list = regions[key];
      if (!Array.isArray(list)) continue;

      const keptRects = [];
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (item && item.type === 'element' && item.selector) {
          regionsChanged = true;
          if (!seenSelectors.has(item.selector)) {
            seenSelectors.add(item.selector);
            existingEls.push({
              id: item.id || generateId('blur-el'),
              type: 'element',
              selector: item.selector,
              label: item.label || item.selector,
              createdAt: item.createdAt || Date.now(),
            });
            elementsChanged = true;
          }
        } else {
          keptRects.push(item);
        }
      }

      if (keptRects.length !== list.length) {
        if (keptRects.length === 0) delete regions[key];
        else regions[key] = keptRects;
      }
    }

    if (elementsChanged) elementMap[origin] = existingEls;
    if (regionsChanged || elementsChanged) {
      const payload = {};
      if (regionsChanged) payload[STORAGE_KEY] = regions;
      if (elementsChanged) payload[ELEMENTS_STORAGE_KEY] = elementMap;
      await chrome.storage.local.set(payload);
    }

    return { regions, elementMap };
  }

  async function getSettings() {
    const d = await chrome.storage.local.get(SETTINGS_KEY);
    return normalizeSettings(d[SETTINGS_KEY]);
  }

  function normalizeSettings(raw) {
    const strengthNum = Number(raw && raw.strength);
    const strength = Number.isFinite(strengthNum)
      ? Math.min(30, Math.max(2, Math.round(strengthNum)))
      : DEFAULT_SETTINGS.strength;
    const modeType = raw && raw.selectModeType === 'element' ? 'element' : 'area';
    return {
      strength,
      paused: !!(raw && raw.paused),
      selectModeType: modeType,
    };
  }

  async function saveSettings(partial) {
    const next = normalizeSettings({ ...settings, ...partial });
    applySettings(next);
    await chrome.storage.local.set({ [SETTINGS_KEY]: next });
    return next;
  }

  function applySettings(next) {
    settings = normalizeSettings(next);
    document.documentElement.style.setProperty(STRENGTH_VAR, settings.strength + 'px');
    document.documentElement.classList.toggle(PAUSED_ROOT_CLASS, settings.paused);
    if (settings.paused) {
      hideAllRevealed();
    }
    syncPointerTracking();
  }

  /* ---------- fast coordinate-based hover/unhover for area rects ---------- */

  function setRectRevealed(entry, revealed) {
    if (entry.revealed === revealed) return;
    entry.revealed = revealed;
    entry.el.classList.toggle(REVEALED_CLASS, revealed);
  }

  function hideAllRevealed() {
    for (let i = 0; i < activeRects.length; i++) {
      setRectRevealed(activeRects[i], false);
    }
    for (let i = 0; i < scrollOverlayEntries.length; i++) {
      setRectRevealed(scrollOverlayEntries[i], false);
    }
  }

  function updateHoverAt(x, y) {
    for (let i = 0; i < activeRects.length; i++) {
      const r = activeRects[i];
      const inside = x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
      if (inside !== r.revealed) {
        r.revealed = inside;
        r.el.classList.toggle(REVEALED_CLASS, inside);
      }
    }
    for (let i = 0; i < scrollOverlayEntries.length; i++) {
      const o = scrollOverlayEntries[i];
      if (!o.visible) {
        if (o.revealed) {
          o.revealed = false;
          o.el.classList.remove(REVEALED_CLASS);
        }
        continue;
      }
      const inside = x >= o.left && x <= o.right && y >= o.top && y <= o.bottom;
      if (inside !== o.revealed) {
        o.revealed = inside;
        o.el.classList.toggle(REVEALED_CLASS, inside);
      }
    }
  }

  function onPointerMove(e) {
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
    if (selectMode) return;
    updateHoverAt(lastPointerX, lastPointerY);
  }

  function onPointerLeaveWindow() {
    lastPointerX = -1;
    lastPointerY = -1;
    hideAllRevealed();
  }

  function onVisibilityChange() {
    if (document.hidden) hideAllRevealed();
  }

  function syncPointerTracking() {
    const shouldTrack = (activeRects.length > 0 || scrollOverlayEntries.length > 0) && !settings.paused;
    if (shouldTrack === pointerTrackingActive) return;
    pointerTrackingActive = shouldTrack;

    if (shouldTrack) {
      document.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });
      document.documentElement.addEventListener('pointerleave', onPointerLeaveWindow, { passive: true });
      window.addEventListener('blur', onPointerLeaveWindow, { passive: true });
      document.addEventListener('visibilitychange', onVisibilityChange);
    } else {
      document.removeEventListener('pointermove', onPointerMove, { capture: true });
      document.documentElement.removeEventListener('pointerleave', onPointerLeaveWindow);
      window.removeEventListener('blur', onPointerLeaveWindow);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      hideAllRevealed();
    }
  }

  /* ---------- area blur overlay rectangles ---------- */

  function generateId(prefix = 'blur-rect') {
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function createBlurRect(left, top, width, height, id) {
    const rectId = id || generateId('blur-rect');
    const safeWidth = Math.max(Math.round(width), 1);
    const safeHeight = Math.max(Math.round(height), 1);
    const safeLeft = Math.round(left);
    const safeTop = Math.round(top);

    removeBlurRectById(rectId);

    const el = document.createElement('div');
    el.id = rectId;
    el.className = BLUR_CLASS;
    if (rectId === highlightedId) el.classList.add(HIGHLIGHT_CLASS);
    el.style.left = safeLeft + 'px';
    el.style.top = safeTop + 'px';
    el.style.width = safeWidth + 'px';
    el.style.height = safeHeight + 'px';

    document.documentElement.appendChild(el);

    const entry = {
      id: rectId,
      type: 'rect',
      el,
      left: safeLeft,
      top: safeTop,
      right: safeLeft + safeWidth,
      bottom: safeTop + safeHeight,
      width: safeWidth,
      height: safeHeight,
      revealed: false,
    };
    activeRects.push(entry);
    syncPointerTracking();

    dbg('createBlurRect:', rectId, safeLeft, safeTop, safeWidth, safeHeight);
    return entry;
  }

  function removeBlurRectById(id) {
    if (!id) return false;
    const idx = activeRects.findIndex((r) => r.id === id);
    if (idx !== -1) {
      activeRects[idx].el.remove();
      activeRects.splice(idx, 1);
      syncPointerTracking();
      return true;
    }
    const orphan = document.getElementById(id);
    if (orphan) {
      orphan.remove();
      return true;
    }
    return false;
  }

  /* ---------- scrollable-element backdrop overlays ---------- */

  function isScrollableElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (typeof getComputedStyle !== 'function') return false;
    const cs = getComputedStyle(el);
    const ox = cs.overflowX;
    const oy = cs.overflowY;
    const hasScrollStyle =
      ox === 'auto' || ox === 'scroll' || ox === 'overlay' ||
      oy === 'auto' || oy === 'scroll' || oy === 'overlay';
    if (!hasScrollStyle) return false;
    return el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1;
  }

  function getClippedElementBox(el) {
    if (!el || !el.isConnected) return null;
    const r = el.getBoundingClientRect();
    const borderLeft = el.clientLeft || 0;
    const borderTop = el.clientTop || 0;
    const innerWidth = el.clientWidth > 0 ? el.clientWidth : r.width;
    const innerHeight = el.clientHeight > 0 ? el.clientHeight : r.height;

    let left = r.left + borderLeft;
    let top = r.top + borderTop;
    let right = left + innerWidth;
    let bottom = top + innerHeight;

    // Clip to viewport
    left = Math.max(left, 0);
    top = Math.max(top, 0);
    right = Math.min(right, window.innerWidth);
    bottom = Math.min(bottom, window.innerHeight);

    // Clip to overflowing/scrolling ancestors so the blur never bleeds outside panels
    let p = el.parentElement;
    while (p && p !== document.body && p !== document.documentElement) {
      if (typeof getComputedStyle === 'function') {
        const cs = getComputedStyle(p);
        const clipsX = cs.overflowX === 'hidden' || cs.overflowX === 'clip' || cs.overflowX === 'auto' || cs.overflowX === 'scroll';
        const clipsY = cs.overflowY === 'hidden' || cs.overflowY === 'clip' || cs.overflowY === 'auto' || cs.overflowY === 'scroll';
        if (clipsX || clipsY) {
          const pr = p.getBoundingClientRect();
          const pLeft = pr.left + (p.clientLeft || 0);
          const pTop = pr.top + (p.clientTop || 0);
          if (clipsX) {
            left = Math.max(left, pLeft);
            right = Math.min(right, pLeft + (p.clientWidth > 0 ? p.clientWidth : pr.width));
          }
          if (clipsY) {
            top = Math.max(top, pTop);
            bottom = Math.min(bottom, pTop + (p.clientHeight > 0 ? p.clientHeight : pr.height));
          }
        }
      }
      p = p.parentElement;
    }

    const width = right - left;
    const height = bottom - top;
    if (width < 1 || height < 1) return null;
    return { left, top, right, bottom, width, height };
  }

  function positionScrollOverlay(ov) {
    const box = getClippedElementBox(ov.target);
    if (!box) {
      ov.visible = false;
      ov.el.style.display = 'none';
      return;
    }
    ov.visible = true;
    ov.left = box.left;
    ov.top = box.top;
    ov.right = box.right;
    ov.bottom = box.bottom;
    ov.el.style.display = 'block';
    ov.el.style.left = Math.round(box.left) + 'px';
    ov.el.style.top = Math.round(box.top) + 'px';
    ov.el.style.width = Math.round(box.width) + 'px';
    ov.el.style.height = Math.round(box.height) + 'px';
  }

  function updateAllScrollOverlays() {
    for (let i = 0; i < scrollOverlayEntries.length; i++) {
      positionScrollOverlay(scrollOverlayEntries[i]);
    }
    if (!selectMode && lastPointerX >= 0 && lastPointerY >= 0) {
      updateHoverAt(lastPointerX, lastPointerY);
    }
  }

  function onScrollOrResizeForOverlays() {
    if (scrollOverlayRafId) return;
    scrollOverlayRafId = requestAnimationFrame(() => {
      scrollOverlayRafId = 0;
      updateAllScrollOverlays();
    });
  }

  function syncScrollTracking() {
    const shouldTrack = scrollOverlayEntries.length > 0;
    if (shouldTrack === scrollTrackingActive) return;
    scrollTrackingActive = shouldTrack;

    if (shouldTrack) {
      window.addEventListener('scroll', onScrollOrResizeForOverlays, { capture: true, passive: true });
      window.addEventListener('resize', onScrollOrResizeForOverlays, { passive: true });
    } else {
      window.removeEventListener('scroll', onScrollOrResizeForOverlays, { capture: true });
      window.removeEventListener('resize', onScrollOrResizeForOverlays);
      if (scrollOverlayRafId) {
        cancelAnimationFrame(scrollOverlayRafId);
        scrollOverlayRafId = 0;
      }
    }
  }

  function attachScrollOverlay(entry, targetEl) {
    if (entry.overlays.has(targetEl)) {
      positionScrollOverlay(entry.overlays.get(targetEl));
      return;
    }
    const ovEl = document.createElement('div');
    ovEl.className = SCROLL_OVERLAY_CLASS;
    if (entry.id === highlightedId) ovEl.classList.add(HIGHLIGHT_CLASS);
    document.documentElement.appendChild(ovEl);

    const ov = {
      id: entry.id,
      target: targetEl,
      el: ovEl,
      left: 0,
      top: 0,
      right: 0,
      bottom: 0,
      visible: false,
      revealed: false,
    };
    entry.overlays.set(targetEl, ov);
    scrollOverlayEntries.push(ov);
    positionScrollOverlay(ov);
    syncScrollTracking();
    syncPointerTracking();
  }

  function detachScrollOverlay(entry, targetEl) {
    const ov = entry.overlays.get(targetEl);
    if (!ov) return;
    ov.el.remove();
    entry.overlays.delete(targetEl);
    const idx = scrollOverlayEntries.indexOf(ov);
    if (idx !== -1) scrollOverlayEntries.splice(idx, 1);
    syncScrollTracking();
    syncPointerTracking();
  }

  /* ---------- element blur regions ---------- */

  function markElementBlurred(el, id, keepBlurredUntilLeave) {
    el.classList.add(EL_BLUR_CLASS);
    if (id === highlightedId) {
      el.classList.add(EL_HIGHLIGHT_CLASS);
    }
    if (keepBlurredUntilLeave) {
      el.classList.add(EL_JUST_ADDED_CLASS);
      el.addEventListener(
        'pointerleave',
        () => el.classList.remove(EL_JUST_ADDED_CLASS),
        { once: true }
      );
    }
  }

  function unmarkElementBlurred(el) {
    if (!el) return;
    el.classList.remove(EL_BLUR_CLASS, EL_HIGHLIGHT_CLASS, EL_JUST_ADDED_CLASS);
  }

  function syncElementEntry(entry, directEl, keepBlurredUntilLeave) {
    // Drop disconnected nodes and their overlays
    for (const el of entry.els) {
      if (!el || !el.isConnected) {
        detachScrollOverlay(entry, el);
        entry.els.delete(el);
      }
    }

    const matches = [];
    if (directEl && directEl.isConnected) matches.push(directEl);
    if (entry.selector) {
      try {
        const found = document.querySelectorAll(entry.selector);
        for (let i = 0; i < found.length; i++) {
          if (found[i] !== directEl) matches.push(found[i]);
        }
      } catch {
        // invalid selector; skip
      }
    }

    for (let i = 0; i < matches.length; i++) {
      const el = matches[i];
      const scrollable = isScrollableElement(el);

      if (!entry.els.has(el)) {
        entry.els.add(el);
      }

      if (scrollable) {
        // Avoid Chromium's filter + overflow:scroll disappearance bug & keep scrollbars usable
        unmarkElementBlurred(el);
        attachScrollOverlay(entry, el);
      } else {
        detachScrollOverlay(entry, el);
        if (!el.classList.contains(EL_BLUR_CLASS)) {
          markElementBlurred(el, entry.id, keepBlurredUntilLeave && el === directEl);
        } else if (entry.id === highlightedId) {
          el.classList.add(EL_HIGHLIGHT_CLASS);
        }
      }
    }
  }

  function applyElementBlur(item, directEl, keepBlurredUntilLeave) {
    const id = item.id || generateId('blur-el');
    removeBlurElementById(id);

    const entry = {
      id,
      type: 'element',
      selector: item.selector,
      label: item.label || (directEl ? buildElementLabel(directEl) : item.selector),
      els: new Set(),
      overlays: new Map(),
    };
    syncElementEntry(entry, directEl || null, keepBlurredUntilLeave);
    if (!item.label && entry.els.size > 0) {
      const first = entry.els.values().next().value;
      if (first) entry.label = buildElementLabel(first);
    }

    activeElements.push(entry);
    syncElementObserver();
    return entry;
  }

  function removeBlurElementById(id) {
    if (!id) return false;
    const idx = activeElements.findIndex((e) => e.id === id);
    if (idx === -1) return false;
    const entry = activeElements[idx];
    for (const el of entry.els) {
      detachScrollOverlay(entry, el);
      unmarkElementBlurred(el);
    }
    activeElements.splice(idx, 1);
    syncElementObserver();
    return true;
  }

  function rescanAllElements() {
    for (let i = 0; i < activeElements.length; i++) {
      syncElementEntry(activeElements[i], null, false);
    }
  }

  function stopElementObserver() {
    if (pendingObserverTimer) {
      clearTimeout(pendingObserverTimer);
      pendingObserverTimer = 0;
    }
    if (pendingObserver) {
      pendingObserver.disconnect();
      pendingObserver = null;
    }
  }

  function syncElementObserver() {
    if (activeElements.length === 0) {
      stopElementObserver();
      return;
    }
    if (pendingObserver || typeof MutationObserver === 'undefined') return;
    // Stay active while this site has saved element blurs so SPA/dynamic renders stay blurred
    pendingObserver = new MutationObserver(() => {
      if (pendingObserverTimer) return;
      pendingObserverTimer = setTimeout(() => {
        pendingObserverTimer = 0;
        rescanAllElements();
      }, 250);
    });
    pendingObserver.observe(document.documentElement, { childList: true, subtree: true });
  }

  /* ---------- shared region helpers ---------- */

  function clearOnlyRects() {
    for (let i = 0; i < activeRects.length; i++) {
      activeRects[i].el.remove();
    }
    activeRects = [];
    document.querySelectorAll('.' + BLUR_CLASS).forEach((el) => el.remove());
    syncPointerTracking();
  }

  function clearOnlyElements() {
    for (let i = 0; i < activeElements.length; i++) {
      const entry = activeElements[i];
      for (const el of entry.els) {
        detachScrollOverlay(entry, el);
        unmarkElementBlurred(el);
      }
    }
    activeElements = [];
    scrollOverlayEntries.forEach((ov) => ov.el.remove());
    scrollOverlayEntries = [];
    document.querySelectorAll('.' + SCROLL_OVERLAY_CLASS).forEach((el) => el.remove());
    document.querySelectorAll('.' + EL_BLUR_CLASS).forEach((el) => unmarkElementBlurred(el));
    stopElementObserver();
    syncScrollTracking();
    syncPointerTracking();
  }

  function clearAllBlurRects() {
    clearOnlyRects();
    clearOnlyElements();
    highlightedId = null;
  }

  function setHighlightedRegion(id) {
    highlightedId = id || null;
    for (let i = 0; i < activeRects.length; i++) {
      const r = activeRects[i];
      r.el.classList.toggle(HIGHLIGHT_CLASS, r.id === highlightedId);
    }
    for (let i = 0; i < activeElements.length; i++) {
      const entry = activeElements[i];
      for (const el of entry.els) {
        if (!el || !el.isConnected) continue;
        const ov = entry.overlays.get(el);
        if (ov) {
          ov.el.classList.toggle(HIGHLIGHT_CLASS, entry.id === highlightedId);
          el.classList.remove(EL_HIGHLIGHT_CLASS);
        } else {
          el.classList.toggle(EL_HIGHLIGHT_CLASS, entry.id === highlightedId);
        }
      }
    }
  }

  function serializeActiveRegions() {
    const rects = activeRects.map((r) => ({
      id: r.id,
      type: 'rect',
      scope: 'page',
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
    }));
    const elements = activeElements.map((e) => ({
      id: e.id,
      type: 'element',
      scope: 'site',
      selector: e.selector,
      label: e.label,
    }));
    return rects.concat(elements);
  }

  function getActiveCount() {
    return activeRects.length + activeElements.length;
  }

  function getRectsSignature(list) {
    return (list || []).map((item) => item.id).join(',');
  }

  function getElementsSignature(list) {
    return (list || []).map((item) => `${item.id}:${item.selector}`).join(',');
  }

  function applyRectList(list) {
    clearOnlyRects();
    for (const r of list || []) {
      try {
        createBlurRect(r.left, r.top, r.width, r.height, r.id);
      } catch (e) {
        console.warn('Blur Anywhere: failed to restore area blur', r, e);
      }
    }
  }

  function applyElementList(list) {
    clearOnlyElements();
    for (const r of list || []) {
      try {
        if (r && r.selector) applyElementBlur(r, null, false);
      } catch (e) {
        console.warn('Blur Anywhere: failed to restore element blur', r, e);
      }
    }
  }

  /* ---------- apply saved blurs ---------- */

  async function applyStored(includeElements = true) {
    const pageKey = getLocationKey();
    const originKey = getOriginKey();
    const regions = await getRegions();
    applyRectList(regions[pageKey] || []);

    if (includeElements) {
      const elementMap = await getElementMap();
      applyElementList(elementMap[originKey] || []);
    } else {
      rescanAllElements();
    }
  }

  /* ---------- area selection overlay ---------- */

  function createSelectorOverlay() {
    if (overlay) return overlay;
    overlay = document.createElement('div');
    overlay.id = 'blur-selector-overlay';

    const box = document.createElement('div');
    box.className = 'overlay-instructions';

    const title = document.createElement('strong');
    title.textContent = 'Blur Anywhere — drag area';

    const desc = document.createElement('p');
    desc.append('Click and drag to draw a blur rectangle.');
    desc.append(document.createElement('br'));
    desc.append('Hold ');
    const shiftKbd = document.createElement('kbd');
    shiftKbd.textContent = 'Shift';
    desc.append(shiftKbd, ' keep selecting · ');
    const tabKbd = document.createElement('kbd');
    tabKbd.textContent = 'Tab';
    desc.append(tabKbd, ' element mode · ');
    const escKbd = document.createElement('kbd');
    escKbd.textContent = 'Esc';
    desc.append(escKbd, ' cancel');

    box.append(title, desc);
    overlay.append(box);
    document.documentElement.appendChild(overlay);
    return overlay;
  }

  function destroySelectorOverlay() {
    if (overlay) {
      overlay.remove();
      overlay = null;
    }
  }

  function createSelectionRect() {
    removeSelectionRect();
    selectionRect = document.createElement('div');
    selectionRect.id = 'blur-selection-rect';
    selectionSizeEl = document.createElement('span');
    selectionSizeEl.className = 'blur-selection-size';
    selectionRect.appendChild(selectionSizeEl);
    document.documentElement.appendChild(selectionRect);
    return selectionRect;
  }

  function renderSelectionRect(x1, y1, x2, y2) {
    if (!selectionRect) return;
    const left = Math.round(Math.min(x1, x2));
    const top = Math.round(Math.min(y1, y2));
    const width = Math.round(Math.abs(x2 - x1));
    const height = Math.round(Math.abs(y2 - y1));

    selectionRect.style.transform = `translate3d(${left}px, ${top}px, 0)`;
    selectionRect.style.width = width + 'px';
    selectionRect.style.height = height + 'px';
    selectionRect.style.display = 'block';

    const nearBottom = top + height + 28 > window.innerHeight;
    selectionRect.classList.toggle('size-inside', nearBottom);
    if (selectionSizeEl) {
      selectionSizeEl.textContent = `${width} × ${height}`;
    }
    lastRect = { left, top, width, height };
  }

  function hideSelectionRect() {
    if (dragRafId) {
      cancelAnimationFrame(dragRafId);
      dragRafId = 0;
    }
    if (selectionRect) {
      selectionRect.style.display = 'none';
    }
  }

  function removeSelectionRect() {
    if (dragRafId) {
      cancelAnimationFrame(dragRafId);
      dragRafId = 0;
    }
    if (selectionRect) {
      selectionRect.remove();
      selectionRect = null;
      selectionSizeEl = null;
    }
  }

  /* ---------- element picker overlay ---------- */

  function createElementBanner() {
    destroyElementBanner();
    elementBanner = document.createElement('div');
    elementBanner.id = 'blur-element-banner';

    const title = document.createElement('strong');
    title.textContent = 'Pick element';

    const sep1 = document.createTextNode('· Click to blur ·');
    const shiftKbd = document.createElement('kbd');
    shiftKbd.textContent = 'Shift';
    const shiftText = document.createTextNode('multi ·');
    const arrowsKbd = document.createElement('kbd');
    arrowsKbd.textContent = '↑↓';
    const arrowsText = document.createTextNode('parent ·');
    const tabKbd = document.createElement('kbd');
    tabKbd.textContent = 'Tab';
    const tabText = document.createTextNode('area ·');
    const escKbd = document.createElement('kbd');
    escKbd.textContent = 'Esc';
    const escText = document.createTextNode('cancel');

    elementBanner.append(title, sep1, shiftKbd, shiftText, arrowsKbd, arrowsText, tabKbd, tabText, escKbd, escText);
    document.documentElement.appendChild(elementBanner);
  }

  function destroyElementBanner() {
    if (elementBanner) {
      elementBanner.remove();
      elementBanner = null;
    }
  }

  function createElementHighlight() {
    destroyElementHighlight();
    elementHighlight = document.createElement('div');
    elementHighlight.id = 'blur-element-highlight';
    elementLabelEl = document.createElement('span');
    elementLabelEl.className = 'blur-element-label';
    elementHighlight.appendChild(elementLabelEl);
    document.documentElement.appendChild(elementHighlight);
  }

  function destroyElementHighlight() {
    if (pickRafId) {
      cancelAnimationFrame(pickRafId);
      pickRafId = 0;
    }
    if (elementHighlight) {
      elementHighlight.remove();
      elementHighlight = null;
      elementLabelEl = null;
    }
  }

  function renderElementHighlight(el) {
    if (!elementHighlight) return;
    if (!isValidPickTarget(el) || !el.isConnected) {
      elementHighlight.style.display = 'none';
      return;
    }

    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) {
      elementHighlight.style.display = 'none';
      return;
    }

    const left = Math.round(r.left);
    const top = Math.round(r.top);
    const width = Math.round(r.width);
    const height = Math.round(r.height);

    elementHighlight.style.transform = `translate3d(${left}px, ${top}px, 0)`;
    elementHighlight.style.width = width + 'px';
    elementHighlight.style.height = height + 'px';
    elementHighlight.style.display = 'block';
    elementHighlight.classList.toggle('label-below', top < 28);

    if (elementLabelEl) {
      elementLabelEl.textContent = `${buildElementLabel(el)} · ${width}×${height}`;
    }
  }

  function scheduleHighlightRender() {
    if (pickRafId) return;
    pickRafId = requestAnimationFrame(() => {
      pickRafId = 0;
      renderElementHighlight(hoveredEl);
    });
  }

  /* ---------- finalize selections ---------- */

  async function finalizeSelection(rect, keepSelecting) {
    hideSelectionRect();
    if (overlay) overlay.classList.remove('is-dragging');

    if (rect.width < MIN_RECT_SIZE || rect.height < MIN_RECT_SIZE) {
      if (!keepSelecting) disableSelectMode();
      return;
    }

    if (settings.paused) {
      await saveSettings({ paused: false });
    }

    const id = generateId('blur-rect');
    createBlurRect(rect.left, rect.top, rect.width, rect.height, id);

    const regions = await getRegions();
    const key = getLocationKey();
    if (!regions[key]) regions[key] = [];
    regions[key].push({
      id,
      type: 'rect',
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      url: window.location.href,
      createdAt: Date.now(),
    });
    await setRegions(regions);
    dbg('finalizeSelection: saved rect', id, 'for', key);

    lastRect = null;
    if (!keepSelecting) {
      disableSelectMode();
    }
  }

  async function finalizeElementSelection(el, keepSelecting) {
    if (!isValidPickTarget(el)) return;

    const selector = buildSelector(el);
    if (!selector) return;

    // Avoid duplicating the exact same element blur
    const exists = activeElements.some((entry) => entry.selector === selector || entry.els.has(el));
    if (exists) {
      if (!keepSelecting) disableSelectMode();
      return;
    }

    if (settings.paused) {
      await saveSettings({ paused: false });
    }

    const id = generateId('blur-el');
    const label = buildElementLabel(el);
    applyElementBlur({ id, selector, label }, el, true);

    // Save element blur keyed by site origin (not URL path/query/hash)
    const elementMap = await getElementMap();
    const originKey = getOriginKey();
    if (!elementMap[originKey]) elementMap[originKey] = [];
    elementMap[originKey].push({
      id,
      type: 'element',
      selector,
      label,
      createdAt: Date.now(),
    });
    await setElementMap(elementMap);
    dbg('finalizeElementSelection: saved element', id, selector, 'for origin', originKey);

    if (!keepSelecting) {
      disableSelectMode();
    } else {
      hoveredChildStack = [];
      scheduleHighlightRender();
    }
  }

  /* ---------- area mode events ---------- */

  function onSelectMouseDown(e) {
    if (e.button === 2) {
      e.preventDefault();
      e.stopPropagation();
      disableSelectMode();
      return;
    }
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();

    isSelecting = true;
    startX = e.clientX;
    startY = e.clientY;
    if (overlay) overlay.classList.add('is-dragging');
    if (!selectionRect) createSelectionRect();
    renderSelectionRect(startX, startY, startX, startY);
  }

  function onSelectMouseMove(e) {
    if (!isSelecting) return;
    pendingDragX = e.clientX;
    pendingDragY = e.clientY;
    if (!dragRafId) {
      dragRafId = requestAnimationFrame(() => {
        dragRafId = 0;
        if (isSelecting) {
          renderSelectionRect(startX, startY, pendingDragX, pendingDragY);
        }
      });
    }
  }

  function onSelectMouseUp(e) {
    if (e.button !== 0 || !isSelecting) return;
    e.preventDefault();
    e.stopPropagation();
    isSelecting = false;

    if (dragRafId) {
      cancelAnimationFrame(dragRafId);
      dragRafId = 0;
    }
    renderSelectionRect(startX, startY, e.clientX, e.clientY);

    if (!lastRect) {
      disableSelectMode();
      return;
    }
    finalizeSelection(lastRect, e.shiftKey);
  }

  /* ---------- element mode events ---------- */

  function onPickPointerMove(e) {
    pendingPickX = e.clientX;
    pendingPickY = e.clientY;
    if (pickMoveRafId) return;
    pickMoveRafId = requestAnimationFrame(() => {
      pickMoveRafId = 0;
      const target = findSmallestElementAt(pendingPickX, pendingPickY);
      if (!isValidPickTarget(target)) {
        hoveredEl = null;
        hoveredChildStack = [];
        scheduleHighlightRender();
        return;
      }
      if (target !== hoveredEl) {
        hoveredEl = target;
        hoveredChildStack = [];
        scheduleHighlightRender();
      }
    });
  }

  function onPickScrollOrResize() {
    if (hoveredEl) scheduleHighlightRender();
  }

  function onPickSuppress(e) {
    if (e.button === 2 && e.type === 'mousedown') {
      e.preventDefault();
      e.stopPropagation();
      disableSelectMode();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  function onPickClick(e) {
    e.preventDefault();
    e.stopPropagation();
    if (e.button !== 0) return;
    const target = hoveredEl || findSmallestElementAt(e.clientX, e.clientY);
    if (isValidPickTarget(target)) {
      finalizeElementSelection(target, e.shiftKey);
    }
  }

  /* ---------- shared select-mode keys & lifecycle ---------- */

  function onContextMenu(e) {
    e.preventDefault();
    e.stopPropagation();
  }

  function onSelectKeyDown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      disableSelectMode();
      return;
    }

    if (e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      const nextMode = activeSelectType === 'area' ? 'element' : 'area';
      saveSettings({ selectModeType: nextMode }).catch(() => {});
      disableSelectMode();
      enableSelectMode(nextMode);
      return;
    }

    if (activeSelectType === 'element' && hoveredEl) {
      if (e.key === 'ArrowUp') {
        const parent = hoveredEl.parentElement;
        if (isValidPickTarget(parent)) {
          e.preventDefault();
          e.stopPropagation();
          hoveredChildStack.push(hoveredEl);
          hoveredEl = parent;
          scheduleHighlightRender();
        }
      } else if (e.key === 'ArrowDown' && hoveredChildStack.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        hoveredEl = hoveredChildStack.pop();
        scheduleHighlightRender();
      }
    }
  }

  function enableSelectMode(mode) {
    const targetMode = mode === 'element' ? 'element' : mode === 'area' ? 'area' : settings.selectModeType;
    if (selectMode && activeSelectType === targetMode) return;
    if (selectMode) disableSelectMode();

    selectMode = true;
    activeSelectType = targetMode;
    hideAllRevealed();

    document.addEventListener('keydown', onSelectKeyDown, true);
    document.addEventListener('contextmenu', onContextMenu, true);

    if (targetMode === 'element') {
      document.documentElement.classList.add(PICKING_ROOT_CLASS);
      createElementBanner();
      createElementHighlight();
      hoveredEl = null;
      hoveredChildStack = [];

      document.addEventListener('pointermove', onPickPointerMove, { capture: true, passive: true });
      window.addEventListener('scroll', onPickScrollOrResize, { capture: true, passive: true });
      window.addEventListener('resize', onPickScrollOrResize, { passive: true });
      document.addEventListener('pointerdown', onPickSuppress, true);
      document.addEventListener('mousedown', onPickSuppress, true);
      document.addEventListener('mouseup', onPickSuppress, true);
      document.addEventListener('click', onPickClick, true);
    } else {
      createSelectorOverlay();
      createSelectionRect();
      lastRect = null;

      document.addEventListener('mousedown', onSelectMouseDown, true);
      document.addEventListener('mousemove', onSelectMouseMove, true);
      document.addEventListener('mouseup', onSelectMouseUp, true);
    }
  }

  function disableSelectMode() {
    selectMode = false;
    isSelecting = false;
    lastRect = null;
    hoveredEl = null;
    hoveredChildStack = [];

    hideSelectionRect();
    destroySelectorOverlay();
    removeSelectionRect();

    document.documentElement.classList.remove(PICKING_ROOT_CLASS);
    if (pickMoveRafId) {
      cancelAnimationFrame(pickMoveRafId);
      pickMoveRafId = 0;
    }
    destroyElementBanner();
    destroyElementHighlight();

    document.removeEventListener('keydown', onSelectKeyDown, true);
    document.removeEventListener('contextmenu', onContextMenu, true);

    document.removeEventListener('mousedown', onSelectMouseDown, true);
    document.removeEventListener('mousemove', onSelectMouseMove, true);
    document.removeEventListener('mouseup', onSelectMouseUp, true);

    document.removeEventListener('pointermove', onPickPointerMove, { capture: true });
    window.removeEventListener('scroll', onPickScrollOrResize, { capture: true });
    window.removeEventListener('resize', onPickScrollOrResize);
    document.removeEventListener('pointerdown', onPickSuppress, true);
    document.removeEventListener('mousedown', onPickSuppress, true);
    document.removeEventListener('mouseup', onPickSuppress, true);
    document.removeEventListener('click', onPickClick, true);
  }

  /* ---------- SPA support: re-apply when URL changes ---------- */

  function startUrlWatcher() {
    let lastPageKey = getLocationKey();
    const check = () => {
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        const pageKey = getLocationKey();
        if (pageKey !== lastPageKey) {
          lastPageKey = pageKey;
          applyStored(false);
        } else {
          rescanAllElements();
        }
      }
    };

    window.addEventListener('popstate', check);
    window.addEventListener('hashchange', check);
    setInterval(check, 1000);
  }

  /* ---------- keep tabs synced via storage events ---------- */

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;

    if (changes[SETTINGS_KEY]) {
      applySettings(changes[SETTINGS_KEY].newValue);
    }

    if (changes[STORAGE_KEY]) {
      const pageKey = getLocationKey();
      const nextMap = changes[STORAGE_KEY].newValue || {};
      const nextList = nextMap[pageKey] || [];
      if (getRectsSignature(activeRects) !== getRectsSignature(nextList)) {
        applyRectList(nextList);
      }
    }

    if (changes[ELEMENTS_STORAGE_KEY]) {
      const originKey = getOriginKey();
      const nextMap = changes[ELEMENTS_STORAGE_KEY].newValue || {};
      const nextList = nextMap[originKey] || [];
      if (getElementsSignature(activeElements) !== getElementsSignature(nextList)) {
        applyElementList(nextList);
      }
    }
  });

  /* ---------- init ---------- */

  async function init() {
    try {
      const s = await getSettings();
      applySettings(s);
    } catch {
      applySettings(DEFAULT_SETTINGS);
    }
    try {
      const { regions, elementMap } = await migrateLegacyElementBlurs();
      applyRectList(regions[getLocationKey()] || []);
      applyElementList(elementMap[getOriginKey()] || []);
    } catch {
      await applyStored(true);
    }
    startUrlWatcher();
  }

  init();

  /* ---------- messages from popup / background ---------- */

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    let responded = false;
    function safeSend(data) {
      if (responded) return;
      responded = true;
      sendResponse(data);
    }

    try {
      if (!msg || !msg.action) return false;

      if (msg.action === 'getState') {
        safeSend({
          selectMode,
          activeSelectType,
          settings,
          regions: serializeActiveRegions(),
          count: getActiveCount(),
          locationKey: getLocationKey(),
        });
        return false;
      }

      if (msg.action === 'getSelectMode') {
        safeSend({ selectMode, activeSelectType });
        return false;
      }

      if (msg.action === 'toggleSelect') {
        const mode = msg.mode === 'element' ? 'element' : msg.mode === 'area' ? 'area' : settings.selectModeType;
        if (selectMode && (!msg.mode || activeSelectType === mode)) {
          disableSelectMode();
        } else {
          enableSelectMode(mode);
        }
        safeSend({ selectMode, activeSelectType });
        return false;
      }

      if (msg.action === 'enableSelect') {
        enableSelectMode(msg.mode);
        safeSend({ selectMode, activeSelectType });
        return false;
      }

      if (msg.action === 'updateSettings') {
        saveSettings(msg.settings || {})
          .then((next) => safeSend({ ok: true, settings: next }))
          .catch((e) => safeSend({ ok: false, error: e.message }));
        return true;
      }

      if (msg.action === 'highlightRegion') {
        setHighlightedRegion(msg.id || null);
        safeSend({ ok: true });
        return false;
      }

      if (msg.action === 'deleteRegion') {
        const targetId = msg.id;
        const removedRect = removeBlurRectById(targetId);
        const removedEl = removeBlurElementById(targetId);
        if (highlightedId === targetId) highlightedId = null;

        const tasks = [];
        if (removedRect || !removedEl) {
          tasks.push(
            getRegions().then((regions) => {
              const key = getLocationKey();
              if (regions[key]) {
                const next = regions[key].filter((r) => r.id !== targetId);
                if (next.length !== regions[key].length) {
                  if (next.length === 0) delete regions[key];
                  else regions[key] = next;
                  return setRegions(regions);
                }
              }
            })
          );
        }
        if (removedEl || !removedRect) {
          tasks.push(
            getElementMap().then((elementMap) => {
              const origin = getOriginKey();
              if (elementMap[origin]) {
                const next = elementMap[origin].filter((e) => e.id !== targetId);
                if (next.length !== elementMap[origin].length) {
                  if (next.length === 0) delete elementMap[origin];
                  else elementMap[origin] = next;
                  return setElementMap(elementMap);
                }
              }
            })
          );
        }

        Promise.all(tasks)
          .then(() => {
            safeSend({ ok: true, regions: serializeActiveRegions(), count: getActiveCount() });
          })
          .catch((e) => {
            safeSend({ ok: false, error: e.message });
          });
        return true;
      }

      if (msg.action === 'clearSite') {
        const pageKey = getLocationKey();
        const originKey = getOriginKey();
        clearAllBlurRects();
        Promise.all([
          getRegions().then((regions) => {
            if (regions[pageKey]) {
              delete regions[pageKey];
              return setRegions(regions);
            }
          }),
          getElementMap().then((elementMap) => {
            if (elementMap[originKey]) {
              delete elementMap[originKey];
              return setElementMap(elementMap);
            }
          }),
        ])
          .then(() => {
            safeSend({ ok: true, regions: [], count: 0 });
          })
          .catch((e) => {
            safeSend({ ok: false, error: e.message });
          });
        return true;
      }
    } catch (e) {
      console.error('Blur Anywhere: message handler error', e);
      safeSend({ error: e.message });
      return false;
    }

    return false;
  });
})();
