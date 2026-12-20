// ===== Blur Anywhere — Popup =====

const toggleBtn = document.getElementById('toggleBtn');
const modeAreaBtn = document.getElementById('modeAreaBtn');
const modeElementBtn = document.getElementById('modeElementBtn');
const statusPill = document.getElementById('statusPill');
const notice = document.getElementById('notice');
const pauseToggle = document.getElementById('pauseToggle');
const strengthRange = document.getElementById('strengthRange');
const strengthValue = document.getElementById('strengthValue');
const regionCount = document.getElementById('regionCount');
const regionsList = document.getElementById('regionsList');
const clearBtn = document.getElementById('clearBtn');

const SETTINGS_KEY = 'blurSettings';
const DEFAULT_SETTINGS = { strength: 8, paused: false, selectModeType: 'area' };

let currentTab = null;
let currentState = {
  selectMode: false,
  settings: { ...DEFAULT_SETTINGS },
  regions: [],
};

function isSupportedUrl(url) {
  return typeof url === 'string' && /^https?:\/\//.test(url);
}

function getSelectedModeType() {
  return currentState.settings && currentState.settings.selectModeType === 'element'
    ? 'element'
    : 'area';
}

function showNotice(text) {
  if (!text) {
    notice.hidden = true;
    notice.textContent = '';
    return;
  }
  notice.textContent = text;
  notice.hidden = false;
}

function updateModeButtons(modeType) {
  const isElement = modeType === 'element';
  modeAreaBtn.classList.toggle('active', !isElement);
  modeElementBtn.classList.toggle('active', isElement);
}

function updateToggleButton(selectMode, modeType) {
  toggleBtn.innerHTML = '';
  const label = document.createElement('span');
  if (selectMode) {
    label.textContent = 'Cancel Select Mode';
  } else {
    label.textContent = modeType === 'element' ? 'Pick Element to Blur' : 'Select Area to Blur';
  }
  toggleBtn.appendChild(label);
  if (!selectMode) {
    const kbd = document.createElement('kbd');
    kbd.textContent = 'Alt+Shift+B';
    toggleBtn.appendChild(kbd);
  }
  toggleBtn.className = 'btn ' + (selectMode ? 'danger' : 'primary');
}

function updateStatusPill(selectMode, paused) {
  if (selectMode) {
    statusPill.textContent = 'SELECT';
    statusPill.className = 'status-pill on';
  } else if (paused) {
    statusPill.textContent = 'PAUSED';
    statusPill.className = 'status-pill paused';
  } else {
    statusPill.textContent = 'ACTIVE';
    statusPill.className = 'status-pill on';
  }
}

function renderRegions(regions) {
  const list = Array.isArray(regions) ? regions : [];
  regionCount.textContent = String(list.length);
  clearBtn.disabled = list.length === 0 || !currentTab || !isSupportedUrl(currentTab.url);
  regionsList.innerHTML = '';

  if (list.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No blurs active here yet.';
    regionsList.appendChild(empty);
    return;
  }

  list.forEach((r, idx) => {
    const isElement = r.type === 'element';
    const item = document.createElement('div');
    item.className = 'region-item';
    if (isElement && r.selector) {
      item.title = `${r.selector} (all pages on this site)`;
    } else {
      item.title = 'This page only';
    }

    const meta = document.createElement('div');
    meta.className = 'region-meta';

    const indexEl = document.createElement('span');
    indexEl.className = 'region-index';
    indexEl.textContent = '#' + (idx + 1);

    const typeEl = document.createElement('span');
    typeEl.className = 'region-type ' + (isElement ? 'element' : 'rect');
    typeEl.textContent = isElement ? 'Elem' : 'Area';

    const dimsEl = document.createElement('span');
    dimsEl.className = 'region-dims';
    dimsEl.textContent = isElement
      ? r.label || r.selector
      : `${r.width} × ${r.height} (${r.left}, ${r.top})`;

    meta.append(indexEl, typeEl, dimsEl);

    const delBtn = document.createElement('button');
    delBtn.className = 'region-delete';
    delBtn.type = 'button';
    delBtn.title = 'Remove this blur';
    delBtn.setAttribute('aria-label', `Remove blur #${idx + 1}`);
    delBtn.textContent = '×';

    item.addEventListener('mouseenter', () => {
      if (currentTab && isSupportedUrl(currentTab.url)) {
        sendToTab(currentTab, { action: 'highlightRegion', id: r.id }).catch(() => {});
      }
    });
    item.addEventListener('mouseleave', () => {
      if (currentTab && isSupportedUrl(currentTab.url)) {
        sendToTab(currentTab, { action: 'highlightRegion', id: null }).catch(() => {});
      }
    });

    delBtn.addEventListener('click', async () => {
      if (!currentTab) return;
      try {
        const res = await sendToTab(currentTab, { action: 'deleteRegion', id: r.id });
        currentState.regions = (res && res.regions) || [];
        renderRegions(currentState.regions);
      } catch (e) {
        showNotice(e.message);
      }
    });

    item.append(meta, delBtn);
    regionsList.appendChild(item);
  });
}

function renderState(state) {
  currentState = state;
  const settings = { ...DEFAULT_SETTINGS, ...(state.settings || {}) };
  currentState.settings = settings;

  const modeType = getSelectedModeType();
  pauseToggle.checked = !!settings.paused;
  strengthRange.value = String(settings.strength);
  strengthValue.textContent = settings.strength + 'px';
  updateModeButtons(modeType);
  updateToggleButton(!!state.selectMode, modeType);
  updateStatusPill(!!state.selectMode, !!settings.paused);
  renderRegions(state.regions);
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function sendWithTimeout(tabId, msg) {
  const channel = chrome.tabs.sendMessage(tabId, msg);
  const timeout = new Promise((_, reject) =>
    setTimeout(() => reject(new Error('Page did not respond. Try refreshing.')), 2500)
  );
  return Promise.race([channel, timeout]);
}

async function injectContentScript(tabId) {
  await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css'] });
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
}

async function sendToTab(tab, msg) {
  try {
    return await sendWithTimeout(tab.id, msg);
  } catch (err) {
    const message = String((err && err.message) || err);
    if (
      message.includes('Receiving end does not exist') ||
      message.includes('Could not establish connection')
    ) {
      await injectContentScript(tab.id);
      return await sendWithTimeout(tab.id, msg);
    }
    throw err;
  }
}

async function loadSettingsFallback() {
  const d = await chrome.storage.local.get(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...(d[SETTINGS_KEY] || {}) };
}

async function refresh() {
  showNotice('');
  currentTab = await getActiveTab();
  const supported = currentTab && isSupportedUrl(currentTab.url);
  toggleBtn.disabled = !supported;

  if (!supported) {
    const settings = await loadSettingsFallback();
    currentState = { selectMode: false, settings, regions: [] };
    statusPill.textContent = 'N/A';
    statusPill.className = 'status-pill off';
    pauseToggle.checked = !!settings.paused;
    strengthRange.value = String(settings.strength);
    strengthValue.textContent = settings.strength + 'px';
    updateModeButtons(getSelectedModeType());
    updateToggleButton(false, getSelectedModeType());
    renderRegions([]);
    showNotice('Blur Anywhere works on regular web pages (http/https).');
    return;
  }

  try {
    const state = await sendToTab(currentTab, { action: 'getState' });
    renderState(state);
  } catch (e) {
    const settings = await loadSettingsFallback();
    renderState({ selectMode: false, settings, regions: [] });
    showNotice(e.message || 'Could not reach the page. Refresh and try again.');
  }
}

async function setModeType(mode) {
  const nextMode = mode === 'element' ? 'element' : 'area';
  const next = { ...currentState.settings, selectModeType: nextMode };
  currentState.settings = next;
  updateModeButtons(nextMode);
  updateToggleButton(currentState.selectMode, nextMode);
  try {
    await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  } catch {
    showNotice('Failed to save mode.');
  }
}

modeAreaBtn.addEventListener('click', () => setModeType('area'));
modeElementBtn.addEventListener('click', () => setModeType('element'));

toggleBtn.addEventListener('click', async () => {
  if (!currentTab || !isSupportedUrl(currentTab.url)) return;
  const mode = getSelectedModeType();
  try {
    const res = await sendToTab(currentTab, { action: 'toggleSelect', mode });
    if (res && res.selectMode) {
      window.close();
      return;
    }
    renderState({ ...currentState, selectMode: false });
  } catch (e) {
    showNotice('Could not reach the page. ' + (e.message || ''));
  }
});

pauseToggle.addEventListener('change', async () => {
  const paused = pauseToggle.checked;
  const next = { ...currentState.settings, paused };
  currentState.settings = next;
  updateStatusPill(currentState.selectMode, paused);
  try {
    await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  } catch {
    showNotice('Failed to save setting.');
  }
});

strengthRange.addEventListener('input', () => {
  const strength = Number(strengthRange.value);
  strengthValue.textContent = strength + 'px';
  const next = { ...currentState.settings, strength };
  currentState.settings = next;
  chrome.storage.local.set({ [SETTINGS_KEY]: next }).catch(() => {});
});

clearBtn.addEventListener('click', async () => {
  if (!currentTab || currentState.regions.length === 0) return;
  const rectCount = currentState.regions.filter((r) => r.type !== 'element').length;
  const elCount = currentState.regions.filter((r) => r.type === 'element').length;
  const prompt = elCount > 0 && rectCount > 0
    ? `Remove ${rectCount} page area blur(s) and ${elCount} site-wide element blur(s)?`
    : elCount > 0
      ? `Remove all ${elCount} site-wide element blur(s)?`
      : `Remove all ${rectCount} saved area blur(s) on this page?`;
  if (!confirm(prompt)) return;
  try {
    await sendToTab(currentTab, { action: 'clearSite' });
    renderState({ ...currentState, selectMode: false, regions: [] });
  } catch (e) {
    showNotice('Could not clear blurs. ' + (e.message || ''));
  }
});

window.addEventListener('pagehide', () => {
  if (currentTab && isSupportedUrl(currentTab.url)) {
    chrome.tabs.sendMessage(currentTab.id, { action: 'highlightRegion', id: null }).catch(() => {});
  }
});

document.addEventListener('DOMContentLoaded', refresh);
