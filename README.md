# Blur Anywhere

A lightweight Manifest V3 browser extension for hiding sensitive content on any webpage — ideal for screen sharing, demos, recordings, and screenshots.

<p align="center">
  <img src="imgs/blur_anywhere.png" alt="Blur Anywhere popup" width="340">
</p>

## Features

- **Two selection modes**
  - **Drag Area:** Click and drag a custom rectangle anywhere on the page (saved per page URL).
  - **Pick Element:** Hover and click any HTML element — including small nested elements, badges, and SVG icons (saved site-wide across all URLs on that origin).
- **Instant hover-to-reveal:** Area overlays use GPU-composited opacity toggling with full click-through; element blurs use native CSS `:hover`.
- **Scroll-safe:** Scrollable containers automatically use a scrollbar-excluding overlay so the blur never flickers or disappears while scrolling, and scrollbars remain usable.
- **Adjustable & pausable:** Live blur strength slider (`2px`–`30px`), one-click **Reveal all blurs** pause toggle, and per-item hover highlight + delete in the popup.
- **Keyboard shortcuts:** Quick selection and mode switching without leaving the page.
- **Privacy-first:** No external servers, tracking, or network requests. Everything is stored locally via `chrome.storage.local`.

## Installation (Developer Mode)

Since this extension is not yet published on the Chrome Web Store, load it as an unpacked extension:

1. **Download or clone this repository:**
   ```bash
   git clone https://github.com/ahmedbentabet/blur_anywhere.git
   cd blur_anywhere
   ```
   *(Or click **Code → Download ZIP** on GitHub and unzip it.)*

2. **Open your browser's extensions page:**
   - **Chrome:** `chrome://extensions`
   - **Edge:** `edge://extensions`
   - **Brave:** `brave://extensions`

3. **Enable Developer mode** using the toggle in the top-right corner.

4. **Click "Load unpacked"** and select the folder containing `manifest.json`.

5. *(Optional)* **Pin the extension** from the puzzle-piece icon in your toolbar for quick access.

## Usage

1. Open any `http://` or `https://` page.
2. Click the **Blur Anywhere** icon (or press `Alt+Shift+B`).
3. Choose **Drag Area** or **Pick Element**:
   - **Drag Area:** Click and drag across the region you want to hide.
   - **Pick Element:** Move your cursor over an element and click to blur it.
4. Hover over any blurred region to reveal it instantly; move your cursor away to re-blur it.
5. Open the popup to adjust blur strength, pause/resume all blurs, or hover/delete individual saved rules.

> **Note:** Blurs cannot be applied on browser-internal pages such as `chrome://` URLs or the Chrome Web Store.

## Keyboard Shortcuts

| Shortcut | Context | Action |
| --- | --- | --- |
| `Alt+Shift+B` *(Option+Shift+B on macOS)* | Anywhere | Toggle select mode |
| `Tab` | Select mode | Switch between **Drag Area** and **Pick Element** |
| `Shift` (hold) | Select mode | Keep selecting multiple areas/elements |
| `↑` / `↓` | Element mode | Step up to parent / back down to child element |
| `Esc` or Right-click | Select mode | Cancel selection |

You can customize the global shortcut at `chrome://extensions/shortcuts`.

## Permissions

| Permission | Why it's used |
| --- | --- |
| `storage` | Save blur areas, element selectors, and preferences locally |
| `tabs` | Query the active tab and send messages from the popup |
| `scripting` | Auto-inject the content script into already-open tabs after install/reload |
| `<all_urls>` | Let you blur content on any website you visit |

## Updating

After pulling new changes:
1. Run `git pull` in the project folder.
2. Go to `chrome://extensions` and click the **Reload** icon on **Blur Anywhere**.
3. Refresh any open tabs if needed.

## Project Structure

```text
├── manifest.json   # Extension manifest (MV3)
├── background.js   # Service worker for keyboard shortcut & script injection
├── content.js      # Area/element selection, hover reveal, scroll overlays, storage sync
├── content.css     # Blur overlay, element filter, and picker styles
├── popup.html      # Extension popup markup
├── popup.css       # Popup styles
├── popup.js        # Popup controls and region management
├── icons/          # Extension icons (16, 48, 128 px)
└── imgs/           # README preview image
```

## Built With

- Vanilla JavaScript, HTML, and CSS (Manifest V3)
- **Gemini Helium (High)** via Antigravity

## License

Add a license of your choice (e.g., [MIT](https://choosealicense.com/licenses/mit/)).
