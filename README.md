# Oracle Expenses — Extension (development)

This folder contains a minimal Chrome extension scaffold (Manifest V3) so you can load and test the extension locally.

Included files
- `manifest.json` — extension manifest (MV3)
- `popup.html`, `popup.js` — extension popup UI
- `background.js` — service worker (background)
- `contentScript.js` — example content script
- `options.html` — options page
- `icons/` — SVG icons (16/48/128)

How to load (Chrome / Edge)

1. Open the browser and go to `chrome://extensions/` (or `edge://extensions/`).
2. Enable **Developer mode** (top-right).
3. Click **Load unpacked** and select the folder that contains `manifest.json`.

Quick test steps

- Open the extension popup by clicking the extension icon; click the **Save Example** button to test `popup.js` and `chrome.storage`.
- Open `chrome://extensions/`, find the loaded extension, and click **Details** → under **Inspect views** click **popup** to open DevTools for the popup (if available).
- To inspect the background service worker: on the extension's card in `chrome://extensions/` click **Service worker** → **Inspect**.
- To verify `contentScript.js`, open any web page and check the page DevTools Console for the log `Oracle Expenses content script injected`.

Reloading after edits

- After you change files, open `chrome://extensions/` and click the circular reload icon on the extension card to load the updated code.

Notes

- This project uses Manifest V3; the background script runs as a service worker in `background.js`.
- `contentScript.js` currently matches `<all_urls>` (see `content_scripts` in `manifest.json`) — narrow this before publishing.
- SVG icons are provided in the `icons/` folder. Replace them with your artwork as needed.

If you want, I can:
- Add a build script or packaging instructions.
- Narrow content script matches and add permissions only as needed.
- Implement a real UI and storage schema for expenses.
