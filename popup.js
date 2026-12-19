// ===== Blur Anywhere — Popup =====

const toggleBtn = document.getElementById('toggleBtn');
const modeText = document.getElementById('modeText');
const status = document.getElementById('status');
const clearBtn = document.getElementById('clearBtn');

function updateUI(on) {
  modeText.textContent = on ? 'ON' : 'OFF';
  modeText.className = on ? 'on' : 'off';
  toggleBtn.textContent = on ? 'Disable Select Mode' : 'Enable Select Mode';
  toggleBtn.className = 'btn ' + (on ? 'danger' : 'primary');
  status.style.display = 'flex';
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function sendToTab(tab, msg) {
  const channel = chrome.tabs.sendMessage(tab.id, msg);

  // Timeout so the popup never hangs if the content script is missing or unresponsive.
  const timeout = new Promise((_, reject) =>
    setTimeout(() => reject(new Error('Content script did not respond. Refresh the page and try again.')), 3000)
  );

  return Promise.race([channel, timeout]);
}

async function refresh() {
  const tab = await getActiveTab();
  if (!tab || !tab.url || !tab.url.startsWith('http')) {
    updateUI(false);
    return;
  }
  try {
    const res = await sendToTab(tab, { action: 'getSelectMode' });
    updateUI(!!(res && res.selectMode));
  } catch (e) {
    updateUI(false);
  }
}

toggleBtn.addEventListener('click', async () => {
  const tab = await getActiveTab();
  if (!tab || !tab.url || !tab.url.startsWith('http')) {
    alert('Blur Anywhere works on regular web pages (http/https).');
    return;
  }
  try {
    const res = await sendToTab(tab, { action: 'toggleSelect' });
    updateUI(!!(res && res.selectMode));
  } catch (e) {
    alert('Could not reach the page.\n\n' + e.message);
  }
});

clearBtn.addEventListener('click', async () => {
  if (!confirm('Remove all saved blurs for this site?')) return;
  const tab = await getActiveTab();
  try {
    const res = await sendToTab(tab, { action: 'clearSite' });
    updateUI(false);
  } catch (e) {
    alert('Could not reach the page.\n\n' + e.message);
  }
});

// Keep status in sync as the user switches tabs or pages reload.
document.addEventListener('DOMContentLoaded', refresh);
chrome.tabs.onActivated.addListener(refresh);
chrome.tabs.onUpdated.addListener(refresh);
