// ===== Blur Anywhere — Background Service Worker =====
// Handles keyboard shortcuts (Alt+Shift+B to toggle select mode).

async function injectContentScript(tabId) {
  await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css'] });
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
}

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-select') return;

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id || !tab.url || !/^https?:\/\//.test(tab.url)) return;

  try {
    await chrome.tabs.sendMessage(tab.id, { action: 'toggleSelect' });
  } catch (err) {
    const message = String((err && err.message) || err);
    if (
      message.includes('Receiving end does not exist') ||
      message.includes('Could not establish connection')
    ) {
      try {
        await injectContentScript(tab.id);
        await chrome.tabs.sendMessage(tab.id, { action: 'toggleSelect' });
      } catch (injectErr) {
        console.warn('Blur Anywhere: could not inject content script', injectErr);
      }
    }
  }
});
