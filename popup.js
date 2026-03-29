document.addEventListener('DOMContentLoaded', () => {
  const statusEl = document.getElementById('status');

  function showStatus(msg, autoReset) {
    if (statusEl) statusEl.textContent = msg;
    if (autoReset) setTimeout(() => { if (statusEl) statusEl.textContent = 'Ready'; }, autoReset);
  }

  // Surface any uncaught error directly in the popup status bar.
  window.addEventListener('error', (e) => {
    showStatus('JS error: ' + (e.message || String(e)));
  });
  window.addEventListener('unhandledrejection', (e) => {
    showStatus('Error: ' + (e.reason && e.reason.message ? e.reason.message : String(e.reason)));
  });

  try {
    const defaultProjectInput   = document.getElementById('defaultProject');
    // [DISABLED] const autoUberCheckbox      = document.getElementById('autoUber');
    // [DISABLED] const autoForeignFeeCheckbox = document.getElementById('autoForeignFee');
    const autoUberCheckbox       = null; // kept so references below don't throw
    const autoForeignFeeCheckbox = null;
    const geminiApiKeyInput     = document.getElementById('geminiApiKey');
    const loadAllBtn            = document.getElementById('loadAll');
    const selectMonthBtn        = document.getElementById('selectMonth');
    const tabButtons            = document.querySelectorAll('.tab-button');
    const tabContents           = document.querySelectorAll('.tab-content');

    function isOracleCloudUrl(url) {
      if (!url) return false;
      try {
        const u = new URL(url);
        return /(^|\.)oraclecloud\.com$/i.test(u.hostname);
      } catch (e) {
        return false;
      }
    }

    // [DISABLED] Tab switching — tabs merged into single view
    // tabButtons.forEach(btn => {
    //   btn.addEventListener('click', () => {
    //     tabButtons.forEach(b => b.classList.remove('active'));
    //     tabContents.forEach(c => c.classList.remove('active'));
    //     btn.classList.add('active');
    //     const target = document.getElementById(btn.dataset.tab);
    //     if (target) target.classList.add('active');
    //   });
    // });

    const aiLogTextarea = document.getElementById('aiLog');
    const aiLogCopyBtn  = document.getElementById('aiLogCopy');

    function renderAiLog(entry) {
      if (!aiLogTextarea) return;
      if (!entry || !Array.isArray(entry.lines)) { aiLogTextarea.value = ''; return; }
      aiLogTextarea.value = entry.lines.join('\n');
      aiLogTextarea.scrollTop = aiLogTextarea.scrollHeight;
    }

    if (aiLogCopyBtn && aiLogTextarea) {
      aiLogCopyBtn.addEventListener('click', () => {
        const text = aiLogTextarea.value;
        if (!text) return;
        navigator.clipboard.writeText(text).then(() => {
          aiLogCopyBtn.textContent = 'Copied!';
          setTimeout(() => { aiLogCopyBtn.textContent = 'Copy'; }, 1500);
        }).catch(() => {
          // Fallback: select the textarea text so the user can Ctrl+C.
          aiLogTextarea.select();
        });
      });
    }

    // ── Storage helpers ────────────────────────────────────────────────────────
    async function load() {
      try {
        const data = await chrome.storage.local.get(['defaultProject', 'autoUber', 'autoForeignFee', 'groqApiKey', 'geminiApiKey', 'aiLastLog']);
        if (defaultProjectInput && data.defaultProject) defaultProjectInput.value = data.defaultProject;
        // [DISABLED] if (autoUberCheckbox       && data.autoUber)       autoUberCheckbox.checked       = data.autoUber;
        // [DISABLED] if (autoForeignFeeCheckbox && data.autoForeignFee) autoForeignFeeCheckbox.checked  = data.autoForeignFee;
        // Prefer groqApiKey; fall back to old geminiApiKey if migrating.
        if (geminiApiKeyInput) geminiApiKeyInput.value = data.groqApiKey || data.geminiApiKey || '';
        renderAiLog(data.aiLastLog);
      } catch (e) {
        showStatus('Load error: ' + e.message);
      }
    }

    // Refresh log in real-time while popup is open.
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes.aiLastLog) {
          renderAiLog(changes.aiLastLog.newValue);
        }
      });
    } catch (e) {}

    async function saveField(key, value) {
      try {
        await chrome.storage.local.set({ [key]: value });
        showStatus('Auto-saved', 1000);
      } catch (e) {
        showStatus('Save error: ' + e.message);
      }
    }

    // Load saved values first — before any code that could throw.
    load();

    // ── Auto-save on change ────────────────────────────────────────────────────
    if (defaultProjectInput)    defaultProjectInput.addEventListener('input',  () => saveField('defaultProject',  defaultProjectInput.value));
    // [DISABLED] if (autoUberCheckbox)       autoUberCheckbox.addEventListener('change',    () => saveField('autoUber',        autoUberCheckbox.checked));
    // [DISABLED] if (autoForeignFeeCheckbox) autoForeignFeeCheckbox.addEventListener('change', () => saveField('autoForeignFee', autoForeignFeeCheckbox.checked));
    if (geminiApiKeyInput)      geminiApiKeyInput.addEventListener('input',    () => saveField('groqApiKey',      geminiApiKeyInput.value.trim()));

    const helpBtn = document.getElementById('helpBtn');
    if (helpBtn) {
      helpBtn.addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('help.html') }));
    }

    const testApiKeyBtn = document.getElementById('testApiKey');
    if (testApiKeyBtn && geminiApiKeyInput) {
      testApiKeyBtn.addEventListener('click', async () => {
        const key = geminiApiKeyInput.value.trim();
        if (!key) { showStatus('Paste your Groq API key first.'); return; }

        testApiKeyBtn.textContent = 'Testing...';
        testApiKeyBtn.disabled = true;
        testApiKeyBtn.className = 'ai-test-btn';

        try {
          const result = await chrome.runtime.sendMessage({ action: 'testGroqApiKey', apiKey: key });
          if (result && result.ok) {
            const provider = result.provider || 'API';
            testApiKeyBtn.textContent = `${provider} key is valid!`;
            testApiKeyBtn.classList.add('ok');
            showStatus(`${provider} API key works.`, 3000);
          } else {
            const errMsg = (result && result.error) ? result.error : 'Unknown error';
            testApiKeyBtn.textContent = 'Invalid — ' + errMsg;
            testApiKeyBtn.classList.add('err');
            showStatus('Key error: ' + errMsg);
          }
        } catch (e) {
          testApiKeyBtn.textContent = 'Error: ' + e.message;
          testApiKeyBtn.classList.add('err');
        } finally {
          testApiKeyBtn.disabled = false;
          setTimeout(() => {
            testApiKeyBtn.textContent = 'Test API Key';
            testApiKeyBtn.className = 'ai-test-btn';
          }, 4000);
        }
      });
    }

    // ── Load All Items ─────────────────────────────────────────────────────────
    if (loadAllBtn) {
      loadAllBtn.addEventListener('click', () => {
        showStatus('Loading all items...');
        loadAllBtn.disabled = true;

        chrome.tabs.query({active: true, currentWindow: true}, async (tabs) => {
          if (!tabs[0]) { showStatus('No active tab'); loadAllBtn.disabled = false; return; }
          if (!isOracleCloudUrl(tabs[0].url)) { showStatus('This works only on oraclecloud.com'); loadAllBtn.disabled = false; return; }

          const tabId = tabs[0].id;
          function doSend(cb) { chrome.tabs.sendMessage(tabId, {action: 'loadAllItems'}, cb); }

          function handleResult(resp) {
            loadAllBtn.disabled = false;
            if (!resp)             { showStatus('No response from page'); return; }
            if (resp.alreadyRunning) { showStatus('Load all is already running on page'); return; }
            showStatus(resp.total
              ? `Done \u2014 ${resp.total} items loaded`
              : resp.batches > 0
                ? `Done (${resp.batches} batch${resp.batches === 1 ? '' : 'es'})`
                : 'No \u201cLoad More Items\u201d link found on page');
          }

          doSend(async (resp) => {
            if (chrome.runtime.lastError) {
              try { await chrome.scripting.executeScript({target: {tabId}, files: ['contentScript.js']}); }
              catch (injErr) { showStatus('Could not inject into this page'); loadAllBtn.disabled = false; return; }
              doSend((resp2) => {
                if (chrome.runtime.lastError) { showStatus('Extension could not run on this page'); loadAllBtn.disabled = false; return; }
                handleResult(resp2);
              });
              return;
            }
            handleResult(resp);
          });
        });
      });
    }

    // ── Select Expenses by Month ───────────────────────────────────────────────
    if (selectMonthBtn) {
      selectMonthBtn.addEventListener('click', () => {
        const monthValue = window.prompt('Select month as YYYY-MM (example: 2025-12)');
        if (!monthValue) { showStatus('Canceled'); return; }

        const normalizedMonth = monthValue.trim();
        if (!/^\d{4}-\d{2}$/.test(normalizedMonth)) { showStatus('Invalid month format. Use YYYY-MM'); return; }

        showStatus(`Selecting expenses for ${normalizedMonth}...`);
        selectMonthBtn.disabled = true;

        chrome.tabs.query({active: true, currentWindow: true}, async (tabs) => {
          if (!tabs[0]) { showStatus('No active tab'); selectMonthBtn.disabled = false; return; }
          if (!isOracleCloudUrl(tabs[0].url)) { showStatus('This works only on oraclecloud.com'); selectMonthBtn.disabled = false; return; }

          const tabId = tabs[0].id;
          function doSend(cb) { chrome.tabs.sendMessage(tabId, {action: 'selectExpensesByMonth', month: normalizedMonth}, cb); }

          function handleResult(resp) {
            selectMonthBtn.disabled = false;
            if (!resp || !resp.ok) { showStatus((resp && resp.error) ? resp.error : 'No response from page'); return; }
            showStatus(`Selected ${resp.selectedNow + resp.alreadySelected} of ${resp.matched} (${resp.month})`);
          }

          doSend(async (resp) => {
            if (chrome.runtime.lastError) {
              try { await chrome.scripting.executeScript({target: {tabId}, files: ['contentScript.js']}); }
              catch (injErr) { showStatus('Could not inject into this page'); selectMonthBtn.disabled = false; return; }
              doSend((resp2) => {
                if (chrome.runtime.lastError) { showStatus('Extension could not run on this page'); selectMonthBtn.disabled = false; return; }
                handleResult(resp2);
              });
              return;
            }
            handleResult(resp);
          });
        });
      });
    }

  } catch (e) {
    // Last-resort: show any synchronous setup error in the status bar.
    if (statusEl) statusEl.textContent = 'Startup error: ' + e.message;
    console.error('Oracle Expenses popup error:', e);
  }
});
