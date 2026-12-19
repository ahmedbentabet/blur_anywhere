// ===== Blur Anywhere — Content Script =====
// Click-and-drag to select an area (like a screenshot tool).
// Everything inside the selection gets blurred exactly as a rectangle.
// Hover over a blurred part to reveal it. Selections are saved per site.

(function () {
  if (window.blurAnywhereLoaded) return;
  window.blurAnywhereLoaded = true;

  const STORAGE_KEY = 'blurRegions';
  const BLUR_CLASS = 'blur-rect';
  const DEBUG = true;
  function dbg(...args) { if (DEBUG) console.log('[Blur Anywhere]', ...args); }

  let selectMode = false;
  let overlay = null;
  let lastUrl = location.href;

  // Selection (screenshot-style) state
  let isSelecting = false;
  let startX = 0;
  let startY = 0;
  let selectionRect = null;
  let lastRect = null;

  /* ---------- storage ---------- */

  async function getRegions() {
    const d = await chrome.storage.local.get(STORAGE_KEY);
    return d[STORAGE_KEY] || {};
  }

  async function setRegions(regions) {
    await chrome.storage.local.set({ [STORAGE_KEY]: regions });
  }

  /* ---------- blur overlay rectangles ---------- */

  function createBlurRect(left, top, width, height, id) {
    // Remove existing rect with same id (prevents duplicates on re-apply)
    const existing = document.getElementById(id);
    if (existing) existing.remove();

    const el = document.createElement('div');
    el.id = id || 'blur-rect-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    el.className = BLUR_CLASS;
    el.style.position = 'fixed';
    el.style.left = left + 'px';
    el.style.top = top + 'px';
    el.style.width = Math.max(width, 1) + 'px';
    el.style.height = Math.max(height, 1) + 'px';
    el.style.backdropFilter = 'blur(8px)';
    el.style.webkitBackdropFilter = 'blur(8px)';
    el.style.background = 'rgba(255, 255, 255, 0.18)';
    el.style.border = '1px solid rgba(255, 255, 255, 0.35)';
    // No transition — hover clears instantly
    el.style.cursor = 'pointer';
    el.style.zIndex = '2147483646';
    el.style.pointerEvents = 'auto';
    el.style.boxSizing = 'border-box';

    // Hover to reveal: remove blur + let clicks pass through
    el.addEventListener('mouseenter', () => {
      el.style.backdropFilter = 'none';
      el.style.webkitBackdropFilter = 'none';
      el.style.background = 'rgba(255, 255, 255, 0.05)';
      el.style.pointerEvents = 'none';
    });
    el.addEventListener('mouseleave', () => {
      el.style.backdropFilter = 'blur(8px)';
      el.style.webkitBackdropFilter = 'blur(8px)';
      el.style.background = 'rgba(255, 255, 255, 0.18)';
      el.style.pointerEvents = 'auto';
    });

    document.documentElement.appendChild(el);
    dbg('createBlurRect:', el.id, left, top, width, height);
    return el;
  }

  function removeBlurRect(el) {
    if (!el) return;
    el.remove();
  }

  function clearAllBlurRects() {
    document.querySelectorAll('.' + BLUR_CLASS).forEach(el => el.remove());
  }

  // Storage key: origin + pathname (keeps blurs per page URL, not per whole site)
  function getLocationKey() {
    return location.origin + location.pathname;
  }

  /* ---------- apply saved blurs ---------- */

  async function applyStored() {
    const key = getLocationKey();
    dbg('applyStored: reading storage for', key);
    const regions = await getRegions();
    const list = regions[key] || [];
    dbg('applyStored: found', list.length, 'saved rects for', key);

    // Clear existing first to avoid duplicates on re-apply (SPA nav, reload, etc.)
    clearAllBlurRects();

    for (const r of list) {
      try {
        createBlurRect(r.left, r.top, r.width, r.height, r.id);
      } catch (e) {
        console.warn('Blur Anywhere: failed to restore rect', r, e);
      }
    }
  }

  /* ---------- selection overlay ---------- */

  function createSelectorOverlay() {
    if (overlay) return overlay;
    overlay = document.createElement('div');
    overlay.id = 'blur-selector-overlay';
    overlay.innerHTML =
      '<div class="overlay-instructions">' +
      '<strong>Blur Anywhere — select area</strong>' +
      '<p>Click and drag to draw a rectangle.<br>Press <b>Esc</b> to cancel.</p>' +
      '</div>';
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
    const rect = document.createElement('div');
    rect.id = 'blur-selection-rect';
    rect.style.position = 'fixed';
    rect.style.border = '2px solid #ff4d4f';
    rect.style.background = 'rgba(255, 77, 79, 0.12)';
    rect.style.pointerEvents = 'none';
    rect.style.zIndex = '2147483646';
    rect.style.boxSizing = 'border-box';
    rect.style.display = 'none';
    document.documentElement.appendChild(rect);
    return rect;
  }

  function updateSelectionRect(x1, y1, x2, y2) {
    const left = Math.min(x1, x2);
    const top = Math.min(y1, y2);
    const width = Math.abs(x2 - x1);
    const height = Math.abs(y2 - y1);
    selectionRect.style.left = left + 'px';
    selectionRect.style.top = top + 'px';
    selectionRect.style.width = width + 'px';
    selectionRect.style.height = height + 'px';
    selectionRect.style.display = 'block';
    lastRect = { left, top, width, height };
  }

  function hideSelectionRect() {
    if (selectionRect) {
      selectionRect.style.display = 'none';
    }
  }

  function removeSelectionRect() {
    if (selectionRect) {
      selectionRect.remove();
      selectionRect = null;
    }
  }

  /* ---------- finalize selection ---------- */

  async function finalizeSelection(rect) {
    hideSelectionRect();

    const r = {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    };

    // Ignore tiny selections (clicks, not drags)
    if (r.width < 5 || r.height < 5) {
      disableSelectMode();
      return;
    }

    // Create the blur overlay at the exact drag coordinates
    const id = 'blur-rect-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    createBlurRect(r.left, r.top, r.width, r.height, id);

    // Save to storage (keyed by page URL, not just site)
    const regions = await getRegions();
    const key = getLocationKey();
    if (!regions[key]) regions[key] = [];
    regions[key].push({
      id: id,
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      url: window.location.href,
      createdAt: Date.now(),
    });
    await setRegions(regions);
    dbg('finalizeSelection: saved rect', id, 'for', key);

    disableSelectMode();
  }

  /* ---------- selection mode events ---------- */

  function onSelectMouseDown(e) {
    if (e.button !== 0) return;
    isSelecting = true;
    startX = e.clientX;
    startY = e.clientY;
    if (!selectionRect) selectionRect = createSelectionRect();
    updateSelectionRect(startX, startY, startX, startY);
  }

  function onSelectMouseMove(e) {
    if (!isSelecting) return;
    updateSelectionRect(startX, startY, e.clientX, e.clientY);
  }

  function onSelectMouseUp(e) {
    if (e.button !== 0 || !isSelecting) return;
    isSelecting = false;
    if (!lastRect) {
      disableSelectMode();
      return;
    }
    finalizeSelection(lastRect);
  }

  function onEsc(e) {
    if (e.key === 'Escape') {
      hideSelectionRect();
      disableSelectMode();
    }
  }

  function enableSelectMode() {
    selectMode = true;
    const ov = createSelectorOverlay();
    ov.style.display = 'flex';
    removeSelectionRect();
    selectionRect = createSelectionRect();
    lastRect = null;

    document.addEventListener('keydown', onEsc);
    document.addEventListener('mousedown', onSelectMouseDown, true);
    document.addEventListener('mousemove', onSelectMouseMove, true);
    document.addEventListener('mouseup', onSelectMouseUp, true);
    document.addEventListener('contextmenu', (e) => e.preventDefault(), true);
  }

  function disableSelectMode() {
    selectMode = false;
    isSelecting = false;
    hideSelectionRect();
    destroySelectorOverlay();
    removeSelectionRect();
    document.removeEventListener('keydown', onEsc);
    document.removeEventListener('mousedown', onSelectMouseDown, true);
    document.removeEventListener('mousemove', onSelectMouseMove, true);
    document.removeEventListener('mouseup', onSelectMouseUp, true);
    document.removeEventListener('contextmenu', (e) => e.preventDefault(), true);
  }

  /* ---------- SPA support: re-apply when URL changes ---------- */

  function startUrlWatcher() {
    const check = () => {
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        applyStored();
      }
    };

    const origPushState = history.pushState;
    const origReplaceState = history.replaceState;
    history.pushState = function (...args) {
      origPushState.apply(history, args);
      setTimeout(check, 100);
    };
    history.replaceState = function (...args) {
      origReplaceState.apply(history, args);
      setTimeout(check, 100);
    };

    window.addEventListener('popstate', check);
    setInterval(check, 1500);
  }

  /* ---------- init ---------- */

  applyStored();
  startUrlWatcher();

  /* ---------- messages from the popup ---------- */

  chrome.runtime.onMessage.addListener((msg, sendResponse) => {
    let responded = false;
    function safeSend(data) {
      if (responded) return;
      responded = true;
      sendResponse(data);
    }

    try {
      if (msg.action === 'toggleSelect') {
        if (selectMode) disableSelectMode();
        else enableSelectMode();
        safeSend({ selectMode });
        return false;
      }

      if (msg.action === 'getSelectMode') {
        safeSend({ selectMode });
        return false;
      }

      if (msg.action === 'clearSite') {
        const key = getLocationKey();
        clearAllBlurRects();
        getRegions().then((regions) => {
          delete regions[key];
          return setRegions(regions);
        }).then(() => {
          safeSend({ ok: true });
        }).catch(() => {
          safeSend({ ok: false });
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
