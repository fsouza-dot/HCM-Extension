// Content script: detect Oracle HCM Project field and auto-fill a saved default project.
console.log('Oracle Expenses content script injected');

function findCostCenterInput() {
  const inputs = Array.from(document.querySelectorAll('input[role="combobox"], input[type="text"]'));
  for (const inp of inputs) {
    const id = inp.id || '';
    const name = inp.name || '';
    if (/cost.*center|center.*cost/i.test(id) || /cost.*center|center.*cost/i.test(name)) return inp;
    // check aria-describedby
    try {
      const ar = document.getElementById(inp.getAttribute('aria-describedby'));
      if (ar && /cost.*center|center.*cost/i.test(ar.textContent)) return inp;
    } catch (e) {}
  }
  return null;
}

function findProjectInput() {
  const inputs = Array.from(document.querySelectorAll('input[role="combobox"], input[type="text"]'));
  for (const inp of inputs) {
    const id = inp.id || '';
    const name = inp.name || '';
    if (/project/i.test(id) || /project/i.test(name)) return inp;
    // check aria-describedby
    try {
      const ar = document.getElementById(inp.getAttribute('aria-describedby'));
      if (ar && /project/i.test(ar.textContent)) return inp;
    } catch (e) {}
  }
  return null;
}

function waitForProjectInput(timeout = 30000) {
  return new Promise((resolve) => {
    const existing = findProjectInput();
    if (existing) return resolve(existing);
    const obs = new MutationObserver(() => {
      const found = findProjectInput();
      if (found) {
        obs.disconnect();
        resolve(found);
      }
    });
    try {
      obs.observe(document.documentElement || document.body, {childList: true, subtree: true});
    } catch (e) {
      // fallback
      obs.observe(document.body || document.documentElement, {childList: true, subtree: true});
    }
    // safety timeout: keep observing up to `timeout` ms
    const to = setTimeout(() => {
      obs.disconnect();
      resolve(null);
    }, timeout);
  });
}

// --- LOV-aware project setter (v2) ---
// Waits for Oracle's autosuggest popup to show at least one item, then returns it.
async function waitForLOVSuggestion(popup, value, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const s = window.getComputedStyle(popup);
    if (s.display !== 'none' && s.visibility !== 'hidden') {
      const items = Array.from(popup.querySelectorAll('li, [role="option"], [role="listitem"], div.xgk'));
      if (items.length > 0) {
        return items.find(el => (el.textContent || '').toLowerCase().includes(value.toLowerCase())) || items[0];
      }
    }
    await new Promise(r => setTimeout(r, 100));
  }
  return null;
}

// Sets a LOV combobox field using Oracle's own autocomplete mechanism:
//   1. Focus + set value → triggers Oracle's LOV autosuggest query.
//   2. If the suggestion popup appears, click the first matching item.
//   3. If no popup appears, commit with a Tab keypress (Oracle's field commit trigger).
// Returns: 'lov-click' | 'tab-commit' | 'failed'
async function setProjectViaLOV(input, value) {
  input.focus();
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));

  // Wait for the autosuggest popup identified by aria-owns.
  const popupId = input.getAttribute('aria-owns');
  if (popupId) {
    const popup = document.getElementById(popupId);
    if (popup) {
      const suggestion = await waitForLOVSuggestion(popup, value, 2000);
      if (suggestion) {
        suggestion.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        suggestion.dispatchEvent(new MouseEvent('mouseup',   { bubbles: true, cancelable: true }));
        suggestion.dispatchEvent(new MouseEvent('click',     { bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 400));
        if ((input.value || '').trim() !== '') {
          console.log('Oracle Expenses: setProjectViaLOV — lov-click, field:', input.value);
          return 'lov-click';
        }
      }
    }
  }

  // Fallback: Tab key commits the value through Oracle's standard blur/validate path.
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', keyCode: 9, bubbles: true, cancelable: true }));
  await new Promise(r => setTimeout(r, 350));
  input.dispatchEvent(new KeyboardEvent('keyup',   { key: 'Tab', keyCode: 9, bubbles: true }));
  await new Promise(r => setTimeout(r, 350));

  if ((input.value || '').trim() !== '') {
    console.log('Oracle Expenses: setProjectViaLOV — tab-commit, field:', input.value);
    return 'tab-commit';
  }

  console.log('Oracle Expenses: setProjectViaLOV — field empty after all attempts');
  return 'failed';
}
// --- end LOV-aware project setter ---

async function applyDefaultProject(valueFromMsg) {
  const input = await waitForProjectInput(5000);
  if (!input) return console.log('Oracle Expenses: project input not found on this page');
  try {
    if (input.dataset.defaultApplied && input.value && input.value.trim() !== '') return console.log('Oracle Expenses: default already applied to this input');
    if (input.value && input.value.trim() !== '') return console.log('Oracle Expenses: project field already has a value');
  } catch (e) {}

  let data = { defaultProject: cachedApplySettings.defaultProject || '', defaultCostCenter: '' };
  if (valueFromMsg !== undefined) {
    data = { defaultProject: valueFromMsg, defaultCostCenter: '' };
  } else if (extensionApiAvailable) {
    try {
      const stored = await chrome.storage.local.get(['defaultProject', 'defaultCostCenter']);
      data = {
        defaultProject: stored.defaultProject || data.defaultProject,
        defaultCostCenter: stored.defaultCostCenter || ''
      };
      cachedApplySettings.defaultProject = data.defaultProject || cachedApplySettings.defaultProject;
    } catch (e) {
      extensionApiAvailable = false;
      console.warn('Oracle Expenses: applyDefaultProject using cached settings due to storage error', e);
    }
  }
  const value = (valueFromMsg !== undefined) ? valueFromMsg : data.defaultProject;
  if (!value) return console.log('Oracle Expenses: no default project set');

  // v2: use LOV autocomplete mechanism instead of brute-force retry loop.
  const result = await setProjectViaLOV(input, value);
  if (result !== 'failed') {
    input.dataset.defaultApplied = '1';
    console.log('Oracle Expenses: default project applied via', result, ':', value);
  } else {
    console.log('Oracle Expenses: default project could not be applied');
  }

  /* v1 — brute-force retry loop (kept for rollback)
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    input.focus();
    input.value = value;
    input.dispatchEvent(new Event('input', {bubbles: true}));
    input.dispatchEvent(new Event('change', {bubbles: true}));
    await new Promise(r => setTimeout(r, 300));
    if ((input.value || '').trim() === (value || '').trim()) {
      input.dataset.defaultApplied = '1';
      setTimeout(() => input.blur(), 100);
      console.log('Oracle Expenses: default project applied:', value, 'attempt', attempt);
      break;
    }
    console.log('Oracle Expenses: project value not persisted, retry', attempt);
  }
  */

  // also set cost center if set
  const costCenterInput = findCostCenterInput();
  if (costCenterInput && data.defaultCostCenter && (!costCenterInput.value || costCenterInput.value.trim() === '')) {
    await setProjectViaLOV(costCenterInput, data.defaultCostCenter);
    console.log('Oracle Expenses: default cost center applied:', data.defaultCostCenter);
  }
}

// If merchant name contains 'uber', set the Type select to Taxi/Uber (if empty)
// If merchant name contains 'uber', set the Type select to Taxi/Uber (if empty)
function findTypeSelect() {
  let sel = document.querySelector('select[name*="ExpenseTypeId"], select[id*="ExpenseTypeId"]');
  if (sel) return sel;
  // fallback: find select with label text 'Type'
  const labels = Array.from(document.querySelectorAll('label'));
  for (const lbl of labels) {
    if (/^\s*Type\s*$/i.test(lbl.textContent || '')) {
      const forId = lbl.getAttribute('for');
      if (forId) {
        const el = document.getElementById(forId);
        if (el && el.tagName === 'SELECT') return el;
      }
      // try nearby select
      const nearby = lbl.parentElement && lbl.parentElement.querySelector('select');
      if (nearby) return nearby;
    }
  }
  // last resort: any select with option text matching Taxi/Uber
  const selects = Array.from(document.querySelectorAll('select'));
  for (const s of selects) {
    if (Array.from(s.options).some(o => /taxi|uber/i.test(o.text))) return s;
  }
  return null;
}

function findDescriptionTextarea() {
  let ta = document.querySelector('textarea[name*="Description"], textarea[id*="Description"]');
  if (ta) return ta;
  // fallback: find textarea with label 'Description'
  const labels = Array.from(document.querySelectorAll('label'));
  for (const lbl of labels) {
    if (/^\s*Description\s*$/i.test(lbl.textContent || '')) {
      const forId = lbl.getAttribute('for');
      if (forId) {
        const el = document.getElementById(forId);
        if (el && el.tagName === 'TEXTAREA') return el;
      }
      // nearby textarea
      const nearby = lbl.parentElement && lbl.parentElement.querySelector('textarea');
      if (nearby) return nearby;
    }
  }
  return null;
}

function findMerchantText() {
  const span = document.querySelector('span[id*="MerchantName::content"]');
  return span ? span.textContent.trim() : '';
}

function findDescriptionText() {
  const ta = findDescriptionTextarea();
  return ta ? ta.value.trim() : '';
}

function findAmountText() {
  // Try input fields with Amount in id/name
  const inputs = Array.from(document.querySelectorAll('input[type="text"], input[type="number"]'));
  for (const inp of inputs) {
    const id = inp.id || '';
    const name = inp.name || '';
    if (/amount/i.test(id) || /amount/i.test(name)) return inp.value.trim();
    try {
      const ar = document.getElementById(inp.getAttribute('aria-describedby'));
      if (ar && /^amount$/i.test(ar.textContent.trim())) return inp.value.trim();
    } catch (e) {}
  }
  // Try span (read-only Oracle field)
  const span = document.querySelector('span[id*="Amount::content"]');
  return span ? span.textContent.trim() : '';
}

function findLocationText() {
  const inp = document.querySelector('input[aria-label="Expense Location"]') ||
              document.querySelector('input[id*="Location::content"]');
  return inp ? (inp.value || '').trim() : '';
}

function findDateText() {
  const inputs = Array.from(document.querySelectorAll('input[type="text"]'));
  for (const inp of inputs) {
    const id = inp.id || '';
    const name = inp.name || '';
    if (/\bdate\b/i.test(id) || /\bdate\b/i.test(name)) return inp.value.trim();
    try {
      const ar = document.getElementById(inp.getAttribute('aria-describedby'));
      if (ar && /^date$/i.test(ar.textContent.trim())) return inp.value.trim();
    } catch (e) {}
  }
  return '';
}

function getTextForField(field) {
  if (field === 'merchant') return findMerchantText();
  if (field === 'description') return findDescriptionText();
  return '';
}

function applyTypeForRule(typeRegex) {
  try {
    const typeSel = findTypeSelect();
    if (!typeSel) return false;
    const cur = typeSel.value;
    if (cur && cur !== '0' && cur !== '' && cur !== '10') return false;
    const opt = Array.from(typeSel.options).find((o) => typeRegex.test(o.text) || typeRegex.test(o.title || ''));
    if (!opt) return false;
    typeSel.value = opt.value;
    typeSel.dispatchEvent(new Event('input', {bubbles: true}));
    typeSel.dispatchEvent(new Event('change', {bubbles: true}));
    // Clear the defaultApplied marker so the project field can be re-filled
    // after Oracle reacts to the type change and clears dependent fields.
    try { const pi = findProjectInput(); if (pi) delete pi.dataset.defaultApplied; } catch(e) {}
    return true;
  } catch (e) {
    console.error('Oracle Expenses: applyTypeForRule error', e);
    return false;
  }
}

// Define rules for automatic type setting
const typeRules = [
  { match: /uber/i, type: /taxi|uber/i, description: 'Uber', toggleKey: 'autoUber', field: 'merchant' },
  { match: /foreign.*transaction.*fee/i, type: /foreign.*transaction.*fee|foreign.*currency.*transaction/i, description: null, toggleKey: 'autoForeignFee', field: 'description' }
];

function applyMatchingTypeRules(settings = {}) {
  let typeChanged = false;
  for (const rule of typeRules) {
    if (rule.toggleKey && !settings[rule.toggleKey]) continue;
    const text = getTextForField(rule.field);
    if (rule.match.test(text)) {
      console.log('Oracle Expenses: applying rule for', rule.match, 'on field', rule.field, 'text:', text);
      if (applyTypeForRule(rule.type)) {
        typeChanged = true;
        console.log('Oracle Expenses: set Type for rule', rule.match);
        // Note: description handling is done separately below for rules that have it
      }
    }
  }
  return typeChanged;
}

function applyUberTypeIfMerchantMatches() {
  // This function is now replaced by the generic applyMatchingTypeRules
  // Keeping for backward compatibility if needed, but using generic now
  return applyMatchingTypeRules();
}

function applyForeignFeeTypeIfMerchantMatches() {
  // Replaced by generic
  return applyMatchingTypeRules();
}

// Watches the description field and re-fills it whenever Oracle's PPR clears it.
// Oracle queues a server re-render when the expense type changes; that PPR can
// fire any time the user moves the mouse, wiping values we set in the DOM.
// Stops automatically after `durationMs` or if the user types something else.
function maintainDescriptionValue(initialTa, value, durationMs = 15000) {
  let active = true;
  // Capture merchant at start — stable across type-change PPR, changes on next/prev navigation.
  const initialMerchant = findMerchantText();

  function stop() {
    active = false;
    watcher.disconnect();
    clearInterval(poll);
  }

  function refill() {
    if (!active) return;

    // Detect navigation to a different expense: merchant name changed to a non-empty
    // different value. We only stop if the new merchant is clearly different — if it's
    // empty the page may still be mid-PPR (rendering), so we keep watching.
    if (!initialTa.isConnected) {
      const currentMerchant = findMerchantText();
      if (currentMerchant && currentMerchant !== initialMerchant) {
        stop();
        console.log('Oracle Expenses: description watcher stopped — navigated to different expense');
        return;
      }
      // merchant unchanged or temporarily empty = same expense PPR; continue below.
    }

    const ta = findDescriptionTextarea();
    if (!ta) return;
    const current = (ta.value || '').trim();
    // User deliberately typed something different — stop watching.
    if (current !== '' && current !== value) {
      stop();
      return;
    }
    if (current === '') {
      ta.value = value;
      ta.dispatchEvent(new Event('input', {bubbles: true}));
      ta.dispatchEvent(new Event('change', {bubbles: true}));
      console.log('Oracle Expenses: re-filled description after Oracle PPR cleared it');
    }
  }

  // Watch document.body rather than a container derived from initialTa — if Oracle PPR
  // replaces the form section, the original container becomes detached and the observer
  // would silently stop firing. document.body is always connected.
  const watcher = new MutationObserver(refill);
  watcher.observe(document.body, {childList: true, subtree: true});

  // Polling fallback — catches value changes that don't touch the DOM tree.
  const poll = setInterval(refill, 800);

  setTimeout(() => {
    stop();
    console.log('Oracle Expenses: description watcher expired');
  }, durationMs);
}

async function runApplyAction({defaultProject, autoUber, autoForeignFee}) {
  showApplyOverlay();
  try {
    const settings = {autoUber: !!autoUber, autoForeignFee: !!autoForeignFee};

    setApplyOverlayState('Setting expense type...', 20);
    const typeChanged = applyMatchingTypeRules(settings);
    console.log('Oracle Expenses: typeChanged:', !!typeChanged);
    if (typeChanged) {
      // Wait for Oracle to finish re-rendering fields after the type change.
      // 600ms was not enough — Oracle can clear dependent fields asynchronously.
      await new Promise(r => setTimeout(r, 1200));
    }

    const desiredProject = (defaultProject || '').trim();
    const projectInput = findProjectInput();
    const projectAlreadySet = !!(desiredProject && projectInput && (projectInput.value || '').trim() === desiredProject);

    // set project only when needed
    if (desiredProject && !projectAlreadySet) {
      setApplyOverlayState('Setting project...', 50);
      await applyDefaultProject(defaultProject);
      // brief settle time only when we actually changed project
      await new Promise(r => setTimeout(r, 250));
    }

    // set description for Uber rule
    if (settings.autoUber && /uber/i.test(findMerchantText())) {
      const descTa = findDescriptionTextarea();
      if (descTa && !(descTa.value || '').trim()) {
        setApplyOverlayState('Setting description...', 75);
        descTa.value = 'Uber';
        descTa.dispatchEvent(new Event('input', {bubbles: true}));
        descTa.dispatchEvent(new Event('change', {bubbles: true}));
        console.log('Oracle Expenses: set Description to Uber');
        // Start a watcher that re-fills the field if Oracle's deferred PPR
        // clears it (e.g. when the user moves the mouse after a type change).
        // Runs for 15 s then stops, or stops immediately if the user edits it.
        maintainDescriptionValue(descTa, 'Uber', 15000);
      }
    }

    setApplyOverlayState('Done', 100);
    // Brief pause so the user sees "Done" before the overlay disappears.
    await new Promise(r => setTimeout(r, 300));
  } finally {
    hideApplyOverlay();
  }
}

function findLoadMoreLink() {
  const links = Array.from(document.querySelectorAll('a'));
  const byText = links.find((a) => {
    const txt = (a.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
    return txt.includes('load more items') || txt === 'load more';
  });
  if (byText) return byText;

  // Oracle ADF fallback signatures for the list paginator command link.
  const byIdOrAttr = links.find((a) => {
    const id = a.id || '';
    const idx = a.getAttribute('data-afrfchindx') || '';
    return /fchmrlnk/i.test(id) || idx !== '';
  });
  if (byIdOrAttr) return byIdOrAttr;

  return null;
}

let loadAllItemsInProgress = false;
let loadAllOverlayEl = null;

function ensureLoadAllOverlay() {
  if (loadAllOverlayEl && document.contains(loadAllOverlayEl)) return loadAllOverlayEl;

  const overlay = document.createElement('div');
  overlay.id = 'oracle-ext-load-all-overlay';
  overlay.style.position = 'fixed';
  overlay.style.inset = '0';
  overlay.style.zIndex = '2147483647';
  overlay.style.display = 'none';
  overlay.style.alignItems = 'center';
  overlay.style.justifyContent = 'center';
  overlay.style.background = 'rgba(12, 12, 12, 0.55)';
  overlay.style.pointerEvents = 'auto';
  overlay.style.backdropFilter = 'blur(1px)';

  const box = document.createElement('div');
  box.style.minWidth = '280px';
  box.style.maxWidth = '80vw';
  box.style.padding = '16px 18px';
  box.style.borderRadius = '10px';
  box.style.background = '#1d1d1d';
  box.style.color = '#f1f1f1';
  box.style.font = '600 14px "Segoe UI", Arial, sans-serif';
  box.style.border = '1px solid #3a3a3a';
  box.style.boxShadow = '0 14px 30px rgba(0,0,0,0.35)';

  const title = document.createElement('div');
  title.id = 'oracle-ext-load-all-overlay-text';
  title.textContent = 'Loading all items...';
  title.style.marginBottom = '10px';

  const barWrap = document.createElement('div');
  barWrap.style.height = '6px';
  barWrap.style.borderRadius = '999px';
  barWrap.style.background = '#323232';
  barWrap.style.overflow = 'hidden';

  const bar = document.createElement('div');
  bar.id = 'oracle-ext-load-all-overlay-bar';
  bar.style.width = '35%';
  bar.style.height = '100%';
  bar.style.borderRadius = '999px';
  bar.style.background = '#2cc9b6';
  bar.style.transition = 'width 120ms linear';
  barWrap.appendChild(bar);

  box.appendChild(title);
  box.appendChild(barWrap);
  overlay.appendChild(box);
  (document.body || document.documentElement).appendChild(overlay);

  loadAllOverlayEl = overlay;
  return overlay;
}

function setLoadAllOverlayState(text, progressPct) {
  const overlay = ensureLoadAllOverlay();
  const txt = overlay.querySelector('#oracle-ext-load-all-overlay-text');
  const bar = overlay.querySelector('#oracle-ext-load-all-overlay-bar');
  if (txt && text) txt.textContent = text;
  if (bar && Number.isFinite(progressPct)) {
    const pct = Math.max(8, Math.min(100, Math.round(progressPct)));
    bar.style.width = `${pct}%`;
  }
}

function showLoadAllOverlay(text) {
  const overlay = ensureLoadAllOverlay();
  overlay.style.display = 'flex';
  setLoadAllOverlayState(text || 'Loading all items...', 12);
}

function hideLoadAllOverlay() {
  const overlay = ensureLoadAllOverlay();
  overlay.style.display = 'none';
}

// --- Apply-action overlay (same style as load-all overlay) ---
let applyOverlayEl = null;

function ensureApplyOverlay() {
  if (applyOverlayEl && document.contains(applyOverlayEl)) return applyOverlayEl;

  const overlay = document.createElement('div');
  overlay.id = 'oracle-ext-apply-overlay';
  overlay.style.position = 'fixed';
  overlay.style.inset = '0';
  overlay.style.zIndex = '2147483647';
  overlay.style.display = 'none';
  overlay.style.alignItems = 'center';
  overlay.style.justifyContent = 'center';
  overlay.style.background = 'rgba(12, 12, 12, 0.55)';
  overlay.style.pointerEvents = 'auto';
  overlay.style.backdropFilter = 'blur(1px)';

  const box = document.createElement('div');
  box.style.minWidth = '280px';
  box.style.maxWidth = '80vw';
  box.style.padding = '16px 18px';
  box.style.borderRadius = '10px';
  box.style.background = '#1d1d1d';
  box.style.color = '#f1f1f1';
  box.style.font = '600 14px "Segoe UI", Arial, sans-serif';
  box.style.border = '1px solid #3a3a3a';
  box.style.boxShadow = '0 14px 30px rgba(0,0,0,0.35)';

  const title = document.createElement('div');
  title.id = 'oracle-ext-apply-overlay-text';
  title.textContent = 'Applying expense data...';
  title.style.marginBottom = '10px';

  const barWrap = document.createElement('div');
  barWrap.style.height = '6px';
  barWrap.style.borderRadius = '999px';
  barWrap.style.background = '#323232';
  barWrap.style.overflow = 'hidden';

  const bar = document.createElement('div');
  bar.id = 'oracle-ext-apply-overlay-bar';
  bar.style.width = '10%';
  bar.style.height = '100%';
  bar.style.borderRadius = '999px';
  bar.style.background = '#2cc9b6';
  bar.style.transition = 'width 120ms linear';
  barWrap.appendChild(bar);

  box.appendChild(title);
  box.appendChild(barWrap);
  overlay.appendChild(box);
  (document.body || document.documentElement).appendChild(overlay);

  applyOverlayEl = overlay;
  return overlay;
}

function setApplyOverlayState(text, progressPct) {
  const overlay = ensureApplyOverlay();
  const txt = overlay.querySelector('#oracle-ext-apply-overlay-text');
  const bar = overlay.querySelector('#oracle-ext-apply-overlay-bar');
  if (txt && text) txt.textContent = text;
  if (bar && Number.isFinite(progressPct)) {
    const pct = Math.max(8, Math.min(100, Math.round(progressPct)));
    bar.style.width = `${pct}%`;
  }
}

function showApplyOverlay() {
  const overlay = ensureApplyOverlay();
  overlay.style.display = 'flex';
  setApplyOverlayState('Applying expense data...', 10);
}

function hideApplyOverlay() {
  if (applyOverlayEl) applyOverlayEl.style.display = 'none';
}
// --- End apply-action overlay ---

function injectLoadAllItemsLink() {
  const loadMoreLink = findLoadMoreLink();
  if (!loadMoreLink) return;

  const container = loadMoreLink.closest('div');
  if (!container) return;

  if (container.querySelector('#oracle-ext-load-all-items-link')) return;

  const separator = document.createElement('span');
  separator.className = 'xj8';
  separator.id = 'oracle-ext-load-all-items-sep';
  separator.textContent = ' | ';

  const loadAllLink = document.createElement('a');
  loadAllLink.id = 'oracle-ext-load-all-items-link';
  loadAllLink.className = loadMoreLink.className || 'xj9';
  loadAllLink.href = '#';
  loadAllLink.textContent = 'Load All Items';
  loadAllLink.style.marginLeft = '2px';

  loadAllLink.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopImmediatePropagation();
    if (loadAllItemsInProgress) return;

    const originalText = loadAllLink.textContent;
    loadAllLink.style.pointerEvents = 'none';
    loadAllLink.style.opacity = '0.7';
    loadAllLink.textContent = 'Loading all...';
    try {
      const result = await loadAllExpenseItems();
      if (result && result.total) {
        loadAllLink.textContent = `Loaded ${result.total}`;
      } else {
        loadAllLink.textContent = 'Done';
      }
    } catch (err) {
      console.error('Oracle Expenses: load-all link failed', err);
      loadAllLink.textContent = 'Retry Load All';
    } finally {
      setTimeout(() => {
        loadAllLink.style.pointerEvents = '';
        loadAllLink.style.opacity = '';
        if (document.contains(loadAllLink)) {
          loadAllLink.textContent = originalText;
        }
      }, 1200);
    }
  });

  container.insertBefore(separator, loadMoreLink.nextSibling);
  container.insertBefore(loadAllLink, separator.nextSibling);
  console.log('Oracle Expenses: injected Load All Items link');
}

function getLoadMoreCountText() {
  const link = findLoadMoreLink();
  if (!link) return '';
  const span = link.closest('div') && link.closest('div').querySelector('span.xj8');
  return span ? (span.textContent || '').trim() : '';
}

// Parses "1-25 of 92 items" → { visible: 25, total: 92 }
function parseLoadMoreCountText(text) {
  const m = (text || '').match(/(\d+)-(\d+)\s+of\s+(\d+)/i);
  if (m) return { visible: parseInt(m[2], 10), total: parseInt(m[3], 10) };
  return null;
}

function triggerLoadMoreLink(link) {
  if (!link) return;
  try { link.focus(); } catch (e) {}
  try {
    link.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
    link.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  } catch (e) {
    link.click();
  }
}

async function waitForLoadMoreLink(timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const link = findLoadMoreLink();
    if (link) return link;
    await new Promise(r => setTimeout(r, 200));
  }
  return null;
}

async function waitForLoadMoreProgress(beforeCount, timeoutMs = 20000) {
  const start = Date.now();
  let noLinkMs = 0;
  const initialLink = findLoadMoreLink();
  const beforeIdx = initialLink
    ? (initialLink.getAttribute('data-afrfchindx') || ((initialLink.id || '').match(/(\d+)$/) || [])[1] || '')
    : '';

  while (Date.now() - start < timeoutMs) {
    const link = findLoadMoreLink();
    const count = getLoadMoreCountText();
    const currentIdx = link
      ? (link.getAttribute('data-afrfchindx') || ((link.id || '').match(/(\d+)$/) || [])[1] || '')
      : '';

    if (count && count !== beforeCount) {
      return 'advanced';
    }
    if (beforeIdx && currentIdx && currentIdx !== beforeIdx) {
      return 'advanced';
    }
    if (initialLink && !document.contains(initialLink)) {
      // Oracle replaced the command link node after fetch.
      return 'advanced';
    }

    if (!link) {
      noLinkMs += 250;
      // Oracle often removes/recreates this node during refresh.
      if (noLinkMs >= 1500) {
        return 'link-missing';
      }
    } else {
      noLinkMs = 0;
    }

    await new Promise(r => setTimeout(r, 250));
  }

  return 'stalled';
}

async function loadAllExpenseItems() {
  if (loadAllItemsInProgress) {
    return { batches: 0, total: null, alreadyRunning: true };
  }

  loadAllItemsInProgress = true;
  showLoadAllOverlay('Loading all items...');

  let batches = 0;
  let consecutiveStalls = 0;
  const maxBatches = 200; // safety cap
  try {
    while (batches < maxBatches) {
      const link = findLoadMoreLink() || await waitForLoadMoreLink(3500);
      if (!link) break;

      const beforeCount = getLoadMoreCountText();
      setLoadAllOverlayState(`Loading all items... Batch ${batches + 1}`, (batches % 12) * 8 + 12);
      console.log('Oracle Expenses: loadAllItems click', batches + 1, beforeCount);
      triggerLoadMoreLink(link);

      const progressState = await waitForLoadMoreProgress(beforeCount, 20000);
      if (progressState === 'advanced') {
        consecutiveStalls = 0;
        batches++;
        await new Promise(r => setTimeout(r, 250)); // let UI settle
        continue;
      }

      if (progressState === 'link-missing') {
        // Could mean end-of-list OR temporary re-render; wait briefly before deciding.
        const maybeBack = await waitForLoadMoreLink(2500);
        if (!maybeBack) break;
        consecutiveStalls = 0;
        batches++;
        await new Promise(r => setTimeout(r, 250));
        continue;
      }

      if (progressState === 'stalled') {
        consecutiveStalls++;
        setLoadAllOverlayState(`Still working... retry ${consecutiveStalls}`, 92);
        console.warn('Oracle Expenses: loadAllItems stalled waiting for next batch, retry', consecutiveStalls);
        if (consecutiveStalls >= 3) {
          console.warn('Oracle Expenses: loadAllItems timed out waiting for next batch');
          break;
        }
        await new Promise(r => setTimeout(r, 600));
        continue;
      }
    }

    // Parse total from last count span (e.g. "1-92 of 92 items" → 92)
    const allItems = Array.from(document.querySelectorAll('span.xj8'));
    let total = null;
    for (const sp of allItems) {
      const m = (sp.textContent || '').match(/(\d+)\s+items?\s*$/i);
      if (m) { total = parseInt(m[1], 10); break; }
    }

    setLoadAllOverlayState('Load all finished', 100);
    await new Promise(r => setTimeout(r, 450));
    console.log('Oracle Expenses: loadAllItems done, batches:', batches, 'total:', total);
    return { batches, total };
  } finally {
    loadAllItemsInProgress = false;
    hideLoadAllOverlay();
  }
}

function getExpenseRows() {
  const primary = Array.from(document.querySelectorAll('tr[id*=":lv3:"][id$=":rl3"]'));
  if (primary.length) return primary;

  // Fallback for slight Oracle layout variations.
  const checkboxRows = Array.from(document.querySelectorAll('input[type="checkbox"][id*="::content"][id*="check"]'))
    .map((cb) => cb.closest('tr'))
    .filter(Boolean);
  return Array.from(new Set(checkboxRows));
}

let viewOnlyMissingEnabled = false;
let missingFilterDebounceTimer = null;
let searchQuery = '';
let searchDebounceTimer = null;

function rowHasMissingRequiredFields(row) {
  if (!row) return false;
  return /missing\s+required\s+fields/i.test(row.textContent || '');
}

function getExpenseItemContainers() {
  // Oracle expense card containers. Exclude header container (:listItem without trailing number).
  const byClassAndId = Array.from(document.querySelectorAll('div.xjb[id*=":listItem"]')).filter((el) => {
    const id = el.id || '';
    return /:listItem\d+$/i.test(id) || !!el.querySelector('tr[id*="lv3:"][id$=":rl3"]');
  });
  if (byClassAndId.length) return byClassAndId;

  // Fallback: any xjb that contains the expense list table row signature.
  const byRl3 = Array.from(document.querySelectorAll('div.xjb')).filter((el) =>
    !!el.querySelector('tr[id*="lv3:"][id$=":rl3"]')
  );
  if (byRl3.length) return byRl3;

  // Expense Report page uses :rl2 suffix rows instead of :rl3.
  return Array.from(document.querySelectorAll('div.xjb')).filter((el) =>
    !!el.querySelector('tr[id*="lv3:"][id$=":rl2"]')
  );
}

function containerHasMissingRequiredFields(container) {
  if (!container) return false;
  return /missing\s+required\s+fields/i.test(container.textContent || '');
}

function getExpenseContainerSearchText(container) {
  const parts = [];
  // Merchant and location (read-only text spans)
  container.querySelectorAll('span.x25').forEach(s => parts.push(s.textContent));
  // Description textarea
  container.querySelectorAll('textarea').forEach(ta => parts.push(ta.value || ta.textContent || ''));
  // Explicit merchant span used on some layouts
  container.querySelectorAll('span[id*="MerchantName::content"]').forEach(s => parts.push(s.textContent));
  return parts.join(' ').toLowerCase();
}

function findHeaderCountSpan() {
  const header = document.querySelector('div.xjb[id$=":listItem"]');
  if (!header) return null;
  const spans = Array.from(header.querySelectorAll('span.x2tg, span'));
  return spans.find((sp) => /^\(\d+\)$/.test((sp.textContent || '').trim())) || null;
}

function updateVisibleItemsHeaderCount(visibleCount, totalCount) {
  const span = findHeaderCountSpan();
  if (!span) return;

  const currentText = (span.textContent || '').trim();
  if (!span.dataset.oracleExtOriginalCount && /^\(\d+\)$/.test(currentText)) {
    span.dataset.oracleExtOriginalCount = currentText;
  }

  if (viewOnlyMissingEnabled) {
    span.textContent = `(${visibleCount})`;
    return;
  }

  if (Number.isFinite(totalCount) && totalCount >= 0) {
    span.textContent = `(${totalCount})`;
  } else if (span.dataset.oracleExtOriginalCount) {
    span.textContent = span.dataset.oracleExtOriginalCount;
  }
}

function getExpenseRowBlocks() {
  const mainRows = getExpenseRows();
  const mainSet = new Set(mainRows);
  const blocks = [];

  for (const mainRow of mainRows) {
    const blockRows = [mainRow];
    let sib = mainRow.nextElementSibling;
    while (sib && sib.tagName === 'TR' && !mainSet.has(sib)) {
      blockRows.push(sib);
      sib = sib.nextElementSibling;
    }
    blocks.push(blockRows);
  }

  return blocks;
}

function applyViewOnlyMissingFilter() {
  const q = searchQuery.trim().toLowerCase();
  const filterActive = viewOnlyMissingEnabled || !!q;

  function containerVisible(container) {
    if (viewOnlyMissingEnabled && !containerHasMissingRequiredFields(container)) return false;
    if (q && !getExpenseContainerSearchText(container).includes(q)) return false;
    return true;
  }

  const containers = getExpenseItemContainers();
  if (containers.length) {
    const totalCount = containers.length;

    if (!filterActive) {
      const hidden = Array.from(document.querySelectorAll('div[data-oracle-ext-hidden-missing="1"]'));
      hidden.forEach(c => { c.style.display = ''; c.removeAttribute('data-oracle-ext-hidden-missing'); });
      updateVisibleItemsHeaderCount(totalCount, totalCount);
      updateExpenseReportItemsLabel(totalCount, totalCount);
      return;
    }

    let visibleCount = 0;
    for (const container of containers) {
      if (containerVisible(container)) {
        visibleCount++;
        container.style.display = '';
        container.removeAttribute('data-oracle-ext-hidden-missing');
      } else {
        container.style.display = 'none';
        container.setAttribute('data-oracle-ext-hidden-missing', '1');
      }
    }
    updateVisibleItemsHeaderCount(visibleCount, totalCount);
    updateExpenseReportItemsLabel(visibleCount, totalCount);
    return;
  }

  // Fallback for older/alternative layouts that don't expose expense containers.
  if (!filterActive) {
    const hiddenRows = Array.from(document.querySelectorAll('tr[data-oracle-ext-hidden-missing="1"]'));
    hiddenRows.forEach(r => { r.style.display = ''; r.removeAttribute('data-oracle-ext-hidden-missing'); });
    const totalRows = getExpenseRows().length;
    updateVisibleItemsHeaderCount(totalRows, totalRows);
    updateExpenseReportItemsLabel(totalRows, totalRows);
    return;
  }

  const blocks = getExpenseRowBlocks();
  let visibleBlocks = 0;
  for (const blockRows of blocks) {
    const hasMissing = !viewOnlyMissingEnabled || blockRows.some(r => rowHasMissingRequiredFields(r));
    const blockText = blockRows.map(r => {
      const parts = [];
      r.querySelectorAll('span.x25').forEach(s => parts.push(s.textContent));
      r.querySelectorAll('textarea').forEach(ta => parts.push(ta.value || ''));
      return parts.join(' ');
    }).join(' ').toLowerCase();
    const matchesSearch = !q || blockText.includes(q);
    const visible = hasMissing && matchesSearch;
    if (visible) visibleBlocks++;
    for (const row of blockRows) {
      if (visible) {
        row.style.display = '';
        row.removeAttribute('data-oracle-ext-hidden-missing');
      } else {
        row.style.display = 'none';
        row.setAttribute('data-oracle-ext-hidden-missing', '1');
      }
    }
  }
  updateVisibleItemsHeaderCount(visibleBlocks, blocks.length);
  updateExpenseReportItemsLabel(visibleBlocks, blocks.length);
}

function scheduleApplyViewOnlyMissingFilter() {
  if (!viewOnlyMissingEnabled && !searchQuery) return;
  clearTimeout(missingFilterDebounceTimer);
  missingFilterDebounceTimer = setTimeout(() => {
    applyViewOnlyMissingFilter();
  }, 150);
}

function findExpenseReportItemsLabel() {
  const labels = Array.from(document.querySelectorAll('label'));
  return labels.find((lbl) => /expense\s+items\s*\(\d+\)/i.test(lbl.textContent || '')) || null;
}

function updateExpenseReportItemsLabel(visibleCount, totalCount) {
  const lbl = findExpenseReportItemsLabel();
  if (!lbl) return;

  if (!lbl.dataset.oracleExtOriginalText) {
    lbl.dataset.oracleExtOriginalText = lbl.textContent.trim();
  }

  if (viewOnlyMissingEnabled) {
    lbl.textContent = lbl.textContent.replace(/\(\d+\)/, `(${visibleCount})`);
  } else {
    const total = Number.isFinite(totalCount) ? totalCount : visibleCount;
    lbl.textContent = lbl.textContent.replace(/\(\d+\)/, `(${total})`);
  }
}

function findListActionButtonsRow() {
  return document.querySelector('div.themeSectionButtonBar table.xiz tbody tr');
}

function updateViewOnlyMissingButtonUI(btn) {
  if (!btn) return;
  const label = btn.querySelector('.xv1');
  if (label) {
    label.textContent = viewOnlyMissingEnabled ? 'View Only Missing: On' : 'View Only Missing: Off';
  }
  btn.setAttribute('title', viewOnlyMissingEnabled ? 'Show all expenses' : 'Hide expenses without Missing Required Fields');
  btn.classList.toggle('p_AFSelected', viewOnlyMissingEnabled);
}

function injectViewOnlyMissingButton() {
  const row = findListActionButtonsRow();
  if (!row) return;

  let btn = document.getElementById('oracle-ext-view-only-missing-btn');
  if (btn) {
    updateViewOnlyMissingButtonUI(btn);
    return;
  }

  const td = document.createElement('td');
  td.className = 'x1ib';
  td.id = 'oracle-ext-view-only-missing-cell';

  const hiddenAnchor = document.createElement('a');
  hiddenAnchor.style.display = 'none';
  td.appendChild(hiddenAnchor);

  btn = document.createElement('button');
  btn.id = 'oracle-ext-view-only-missing-btn';
  btn.className = 'x3bv x7j';
  btn.type = 'button';
  btn.setAttribute('onclick', 'this.focus();return false;');

  const span = document.createElement('span');
  span.className = 'xv1';
  btn.appendChild(span);

  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopImmediatePropagation();
    viewOnlyMissingEnabled = !viewOnlyMissingEnabled;
    updateViewOnlyMissingButtonUI(btn);
    applyViewOnlyMissingFilter();
    console.log('Oracle Expenses: viewOnlyMissingEnabled', viewOnlyMissingEnabled);
  });

  td.appendChild(btn);
  row.appendChild(td);
  updateViewOnlyMissingButtonUI(btn);
  console.log('Oracle Expenses: injected View Only Missing button');
}

function injectSearchField() {
  if (document.getElementById('oracle-ext-search-input')) return;
  const row = findListActionButtonsRow();
  if (!row) return;

  const td = document.createElement('td');
  td.className = 'x1ib';
  td.id = 'oracle-ext-search-cell';

  const input = document.createElement('input');
  input.id = 'oracle-ext-search-input';
  input.type = 'text';
  input.placeholder = 'Search expenses…';
  input.setAttribute('aria-label', 'Search expenses');
  input.style.cssText = 'font:13px "Segoe UI",Arial,sans-serif;padding:1px 6px;border:1px solid #bbb;border-radius:3px;width:170px;height:22px;vertical-align:middle;margin-left:6px;';
  if (searchQuery) input.value = searchQuery;

  function onSearchInput() {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      searchQuery = input.value.trim();
      applyViewOnlyMissingFilter();
    }, 150);
  }

  input.addEventListener('input', onSearchInput);
  input.addEventListener('keydown', e => e.stopPropagation());
  input.addEventListener('keyup', e => { e.stopPropagation(); onSearchInput(); });

  td.appendChild(input);
  row.appendChild(td);
  console.log('Oracle Expenses: injected search field (expense list)');
}

// --- View Only Missing button — Expense Report page ---

function isExpenseReportPage() {
  const h1 = document.querySelector('h1');
  return !!(h1 && /expense\s+report\s*:/i.test(h1.textContent || ''));
}

function findExpenseReportActionButtonsRow() {
  // The Actions button on the Expense Report toolbar is a button.x7j with span.xv1 "Actions"
  const btns = Array.from(document.querySelectorAll('button.x3bv.x7j'));
  for (const btn of btns) {
    const label = btn.querySelector('span.xv1');
    if (label && /^actions$/i.test((label.textContent || '').trim())) {
      return btn.closest('tr');
    }
  }
  return null;
}

function updateExpenseReportViewOnlyMissingButtonUI(btnDiv) {
  if (!btnDiv) return;
  const label = btnDiv.querySelector('span.xrk');
  if (label) {
    label.textContent = viewOnlyMissingEnabled ? 'View Only Missing: On' : 'View Only Missing: Off';
  }
  const a = btnDiv.querySelector('a.xrg');
  if (a) {
    a.setAttribute('title', viewOnlyMissingEnabled ? 'Show all expenses' : 'Show only expenses with missing required fields');
  }
}

function injectExpenseReportViewOnlyMissingButton() {
  if (!isExpenseReportPage()) return;

  const existing = document.getElementById('oracle-ext-er-view-only-missing-btn');
  if (existing) {
    updateExpenseReportViewOnlyMissingButtonUI(existing);
    return;
  }

  // Find the "Add Existing" link by its text — more reliable than navigating the
  // Oracle toolbar DOM structure which varies between page instances.
  const addExistingSpan = Array.from(document.querySelectorAll('span.xrk'))
    .find(s => /add\s+existing/i.test(s.textContent || ''));
  if (!addExistingSpan) return;

  const addExistingTd = addExistingSpan.closest('td.x1ib');
  if (!addExistingTd) return;

  const innerRow = addExistingTd.parentElement;
  if (!innerRow || innerRow.tagName !== 'TR') return;

  // Allow the enclosing xix container to grow so our new cell is not clipped.
  const xixContainer = addExistingTd.closest('div.xix');
  if (xixContainer) xixContainer.style.overflow = 'visible';

  const tdInner = document.createElement('td');
  tdInner.className = 'x1ib';
  tdInner.id = 'oracle-ext-er-view-only-missing-cell';

  const hiddenA = document.createElement('a');
  hiddenA.style.display = 'none';
  tdInner.appendChild(hiddenA);

  const btnDiv = document.createElement('div');
  btnDiv.id = 'oracle-ext-er-view-only-missing-btn';
  btnDiv.className = 'x3bv xeq p_AFTextOnly';
  btnDiv.setAttribute('role', 'presentation');

  const a = document.createElement('a');
  a.href = '#';
  a.setAttribute('onclick', 'this.focus();return false');
  a.className = 'xrg';
  a.setAttribute('role', 'button');

  const labelSpan = document.createElement('span');
  labelSpan.className = 'xrk';
  a.appendChild(labelSpan);
  btnDiv.appendChild(a);
  tdInner.appendChild(btnDiv);
  innerRow.appendChild(tdInner);

  a.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopImmediatePropagation();
    viewOnlyMissingEnabled = !viewOnlyMissingEnabled;
    updateExpenseReportViewOnlyMissingButtonUI(btnDiv);
    applyViewOnlyMissingFilter();
    console.log('Oracle Expenses: ER viewOnlyMissingEnabled', viewOnlyMissingEnabled);
  });

  updateExpenseReportViewOnlyMissingButtonUI(btnDiv);
  console.log('Oracle Expenses: injected View Only Missing button on Expense Report page');
}

function injectExpenseReportSearchField() {
  if (!isExpenseReportPage()) return;
  if (document.getElementById('oracle-ext-er-search-input')) return;

  // Find the same inner row used by the View Only Missing button
  const addExistingSpan = Array.from(document.querySelectorAll('span.xrk'))
    .find(s => /add\s+existing/i.test(s.textContent || ''));
  if (!addExistingSpan) return;
  const addExistingTd = addExistingSpan.closest('td.x1ib');
  if (!addExistingTd) return;
  const innerRow = addExistingTd.parentElement;
  if (!innerRow || innerRow.tagName !== 'TR') return;

  const tdInner = document.createElement('td');
  tdInner.className = 'x1ib';
  tdInner.id = 'oracle-ext-er-search-cell';

  const input = document.createElement('input');
  input.id = 'oracle-ext-er-search-input';
  input.type = 'text';
  input.placeholder = 'Search expenses…';
  input.setAttribute('aria-label', 'Search expenses');
  input.style.cssText = 'font:13px "Segoe UI",Arial,sans-serif;padding:1px 6px;border:1px solid #bbb;border-radius:3px;width:170px;height:22px;vertical-align:middle;margin-left:6px;';
  if (searchQuery) input.value = searchQuery;

  function onErSearchInput() {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      searchQuery = input.value.trim();
      applyViewOnlyMissingFilter();
    }, 150);
  }

  input.addEventListener('input', onErSearchInput);
  input.addEventListener('keydown', e => e.stopPropagation());
  input.addEventListener('keyup', e => { e.stopPropagation(); onErSearchInput(); });

  tdInner.appendChild(input);
  innerRow.appendChild(tdInner);
  console.log('Oracle Expenses: injected search field (expense report)');
}

// --- Select by Month ---

async function runSelectByMonth(monthNum) {
  const monthStr = String(monthNum).padStart(2, '0');

  function getRowsForMonth() {
    return getExpenseRows().filter(row => {
      const ym = parseYearMonthFromRow(row);
      return ym && ym.split('-')[1] === monthStr;
    });
  }

  function lastLoadedRowIsFromMonth() {
    const rows = getExpenseRows();
    if (!rows.length) return false;
    const ym = parseYearMonthFromRow(rows[rows.length - 1]);
    return !!(ym && ym.split('-')[1] === monthStr);
  }

  async function loadOneBatch(label, pct) {
    const link = findLoadMoreLink();
    if (!link) return false;
    const beforeCount = getLoadMoreCountText();
    setLoadAllOverlayState(label, pct);
    triggerLoadMoreLink(link);
    const state = await waitForLoadMoreProgress(beforeCount, 20000);
    await new Promise(r => setTimeout(r, 300));
    return state !== 'stalled';
  }

  showLoadAllOverlay('Selecting month ' + monthNum + '...');

  try {
    // Phase 1 — Load until we find at least one expense for the target month.
    let matches = getRowsForMonth();
    let batches = 0;
    while (matches.length === 0 && batches < 150) {
      if (!findLoadMoreLink()) break;
      const ok = await loadOneBatch('Searching — batch ' + (batches + 1) + ' (16 items)...', Math.min(15 + batches, 55));
      if (!ok) break;
      batches++;
      matches = getRowsForMonth();
    }

    if (matches.length === 0) {
      setLoadAllOverlayState('No expenses found for month ' + monthNum, 100);
      await new Promise(r => setTimeout(r, 2000));
      return;
    }

    // Phase 2 — If the last loaded row is still from the target month,
    // keep loading — there may be more expenses for that month below.
    let extraBatches = 0;
    while (lastLoadedRowIsFromMonth() && extraBatches < 150) {
      if (!findLoadMoreLink()) break;
      const ok = await loadOneBatch('Last item is month ' + monthNum + ', loading more... (batch ' + (extraBatches + 1) + ')', Math.min(60 + extraBatches, 85));
      if (!ok) break;
      extraBatches++;
    }

    // Phase 3 — Select all matching checkboxes.
    matches = getRowsForMonth();
    setLoadAllOverlayState('Selecting ' + matches.length + ' expense(s)...', 90);

    let selected = 0;
    let alreadyChecked = 0;
    for (const row of matches) {
      const checkbox = row.querySelector('input[type="checkbox"][id*="::content"]');
      if (!checkbox) continue;
      if (checkbox.checked) { alreadyChecked++; continue; }
      setCheckboxChecked(checkbox);
      selected++;
      await new Promise(r => setTimeout(r, 20));
    }

    const total = selected + alreadyChecked;
    setLoadAllOverlayState('Done — ' + total + ' expense(s) for month ' + monthNum + ' selected', 100);
    console.log('Oracle Expenses: selectByMonth done', { month: monthNum, total, selected, alreadyChecked, batches, extraBatches });
    await new Promise(r => setTimeout(r, 1800));
  } finally {
    hideLoadAllOverlay();
  }
}

function injectSelectByMonthButton() {
  if (document.getElementById('oracle-ext-select-month-btn')) return;

  const row = findListActionButtonsRow();
  if (!row) return;

  const td = document.createElement('td');
  td.className = 'x1ib';
  td.id = 'oracle-ext-select-month-cell';

  const hiddenAnchor = document.createElement('a');
  hiddenAnchor.style.display = 'none';
  td.appendChild(hiddenAnchor);

  const btn = document.createElement('button');
  btn.id = 'oracle-ext-select-month-btn';
  btn.className = 'x3bv x7j';
  btn.type = 'button';
  btn.setAttribute('title', 'Select all expenses for a specific month');
  btn.setAttribute('onclick', 'this.focus();return false;');

  const span = document.createElement('span');
  span.className = 'xv1';
  span.textContent = 'Select by Month';
  btn.appendChild(span);

  btn.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopImmediatePropagation();

    const raw = window.prompt('Enter month number (1–12):');
    if (raw === null) return; // cancelled
    const monthNum = parseInt(raw.trim(), 10);
    if (!monthNum || monthNum < 1 || monthNum > 12) {
      alert('Please enter a valid month number between 1 and 12.');
      return;
    }

    btn.disabled = true;
    btn.style.opacity = '0.7';
    try {
      await runSelectByMonth(monthNum);
    } finally {
      btn.disabled = false;
      btn.style.opacity = '';
    }
  });

  td.appendChild(btn);
  row.appendChild(td);
  console.log('Oracle Expenses: injected Select by Month button');
}

// --- End Select by Month ---

function parseYearMonthFromRow(row) {
  if (!row) return null;
  const linkWithTitle = row.querySelector('a[title*="-"]');
  const titleText = linkWithTitle ? (linkWithTitle.getAttribute('title') || '') : '';
  let m = titleText.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}`;

  const dateLink = row.querySelector('a[id*="commandLink"], a.xnk, a.xmx');
  const dateText = dateLink ? (dateLink.textContent || '').trim() : '';
  m = dateText.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m) {
    const mm = String(parseInt(m[1], 10)).padStart(2, '0');
    const yy = parseInt(m[3], 10);
    const yyyy = yy < 100 ? 2000 + yy : yy;
    return `${yyyy}-${mm}`;
  }

  return null;
}

function setCheckboxChecked(checkbox) {
  if (!checkbox) return false;
  if (checkbox.checked) return true;

  try {
    checkbox.click();
  } catch (e) {}

  if (!checkbox.checked) {
    const label = checkbox.id
      ? document.querySelector(`label[for="${checkbox.id.replace(/"/g, '\\"')}"]`)
      : null;
    if (label) {
      try { label.click(); } catch (e) {}
    }
  }

  if (!checkbox.checked) {
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('input', { bubbles: true }));
    checkbox.dispatchEvent(new Event('change', { bubbles: true }));
  }

  return !!checkbox.checked;
}

async function selectExpensesByMonth(month) {
  const normalized = (month || '').trim();
  if (!/^\d{4}-\d{2}$/.test(normalized)) {
    return { ok: false, error: 'Invalid month format. Use YYYY-MM' };
  }

  await loadAllExpenseItems();
  await new Promise((r) => setTimeout(r, 600));

  const rows = getExpenseRows();
  let matched = 0;
  let selectedNow = 0;
  let alreadySelected = 0;

  for (const row of rows) {
    const rowMonth = parseYearMonthFromRow(row);
    if (rowMonth !== normalized) continue;

    matched++;
    const checkbox = row.querySelector('input[type="checkbox"][id*="::content"]');
    if (!checkbox) continue;

    if (checkbox.checked) {
      alreadySelected++;
      continue;
    }

    const ok = setCheckboxChecked(checkbox);
    if (ok) selectedNow++;
    await new Promise((r) => setTimeout(r, 20));
  }

  console.log('Oracle Expenses: selectExpensesByMonth done', {
    month: normalized,
    rows: rows.length,
    matched,
    selectedNow,
    alreadySelected
  });

  return {
    ok: true,
    month: normalized,
    rows: rows.length,
    matched,
    selectedNow,
    alreadySelected
  };
}

let cachedApplySettings = {
  defaultProject: '',
  autoUber: false,
  autoForeignFee: false
};
let extensionApiAvailable = true;

async function getStoredApplySettings() {
  if (!extensionApiAvailable) {
    return cachedApplySettings;
  }
  try {
    const data = await chrome.storage.local.get(['defaultProject', 'autoUber', 'autoForeignFee']);
    cachedApplySettings = {
      defaultProject: data.defaultProject || '',
      autoUber: !!data.autoUber,
      autoForeignFee: !!data.autoForeignFee
    };
    return cachedApplySettings;
  } catch (e) {
    // Happens on stale content scripts after extension reload; fallback to last known settings.
    extensionApiAvailable = false;
    console.warn('Oracle Expenses: using cached settings due to storage access error', e);
    return cachedApplySettings;
  }
}

// --- Fill with AI ---

async function runFillWithAI() {
  const merchant = findMerchantText();
  const description = findDescriptionText();
  const amount = findAmountText();
  const date = findDateText();
  const location = findLocationText();
  const typeSel = findTypeSelect();

  // Build log: every message gets recorded and saved to storage so the popup can display it.
  const logLines = [];
  const ts = new Date().toLocaleTimeString();
  function log(msg) {
    logLines.push(msg);
    console.log('Oracle Expenses AI:', msg);
  }

  async function saveLog(finalMsg) {
    const entry = {
      time: ts,
      lines: logLines,
      final: finalMsg || logLines[logLines.length - 1] || ''
    };
    try { await chrome.storage.local.set({ aiLastLog: entry }); } catch (e) {}
  }

  log('--- AI Fill started at ' + ts + ' ---');
  log('Merchant: ' + (merchant || '(none)'));
  log('Description: ' + (description || '(none)'));
  log('Amount: ' + (amount || '(none)'));
  log('Date: ' + (date || '(none)'));
  log('Location: ' + (location || '(none)'));

  if (!typeSel) {
    log('ERROR: Could not find the expense type selector on this page.');
    await saveLog();
    alert('Oracle Expenses AI: Could not find the expense type selector on this page.');
    return;
  }

  const availableTypes = Array.from(typeSel.options)
    .filter(o => o.value && o.value !== '0' && o.value !== '')
    .map(o => ({ value: o.value, text: o.text.trim() }));

  log('Available types (' + availableTypes.length + '): ' + availableTypes.map(t => t.text).join(', '));

  if (availableTypes.length === 0) {
    log('ERROR: No expense types found in selector.');
    await saveLog();
    alert('Oracle Expenses AI: No expense types available in the selector.');
    return;
  }

  showApplyOverlay();

  function step(msg, pct) {
    log(msg);
    setApplyOverlayState(msg, pct);
  }

  try {
    step('Sending to Gemini API...', 30);

    let result;
    try {
      result = await chrome.runtime.sendMessage({
        action: 'classifyExpenseWithAI',
        data: { merchant, description, amount, date, location, availableTypes }
      });
    } catch (e) {
      const isInvalidated = /context invalidated|extension context/i.test(e.message || '');
      const msg = isInvalidated
        ? 'Extension was reloaded — please refresh this Oracle page (F5) and try again.'
        : 'Error: ' + (e.message || 'Could not reach background service worker');
      step(msg, 100);
      await saveLog(msg);
      await new Promise(r => setTimeout(r, 3500));
      return;
    }

    if (!result || result.error) {
      const msg = 'AI error: ' + (result ? result.error : 'No response from background');
      step(msg, 100);
      log('Tip: Check that your Gemini API key is set in the popup AI tab.');
      await saveLog(msg);
      await new Promise(r => setTimeout(r, 2500));
      return;
    }

    log('Raw AI response: "' + (result.aiResponse || '') + '"');
    log('AI description: "' + (result.aiDescription || '') + '"');

    const matchedType = result.matchedType;
    if (!matchedType) {
      const msg = 'No match — AI said: "' + (result.aiResponse || '?') + '"';
      step(msg, 100);
      await saveLog(msg);
      await new Promise(r => setTimeout(r, 3000));
      return;
    }

    log('Matched type: "' + matchedType.text + '" (value: ' + matchedType.value + ')');

    // 1 — Set expense type
    step('Setting type: ' + matchedType.text, 50);
    typeSel.value = matchedType.value;
    typeSel.dispatchEvent(new Event('input', { bubbles: true }));
    typeSel.dispatchEvent(new Event('change', { bubbles: true }));
    try { const pi = findProjectInput(); if (pi) delete pi.dataset.defaultApplied; } catch (e) {}

    // Wait for Oracle to settle after type change before filling other fields
    await new Promise(r => setTimeout(r, 1200));

    // 2 — Set description
    const aiDesc = (result.aiDescription || '').trim();
    if (aiDesc) {
      step('Setting description...', 70);
      const descTa = findDescriptionTextarea();
      if (descTa) {
        descTa.value = aiDesc;
        descTa.dispatchEvent(new Event('input', { bubbles: true }));
        descTa.dispatchEvent(new Event('change', { bubbles: true }));
        log('Description set: "' + aiDesc + '"');
        maintainDescriptionValue(descTa, aiDesc, 15000);
      } else {
        log('Description field not found — skipped');
      }
    }

    // 3 — Set project
    step('Setting project...', 85);
    const settings = await getStoredApplySettings();
    if (settings.defaultProject) {
      await applyDefaultProject(settings.defaultProject);
      log('Project set: "' + settings.defaultProject + '"');
    } else {
      log('No default project saved — skipped');
    }

    const doneMsg = 'Done — ' + matchedType.text;
    step(doneMsg, 100);
    await saveLog(doneMsg);
    await new Promise(r => setTimeout(r, 900));
  } catch (e) {
    const msg = 'Unexpected error: ' + e.message;
    log(msg);
    setApplyOverlayState(msg, 100);
    await saveLog(msg);
    await new Promise(r => setTimeout(r, 2500));
  } finally {
    hideApplyOverlay();
  }
}

function injectFillWithAIButton() {
  if (document.getElementById('oracle-ext-fill-ai-btn')) return;

  const row = findPageButtonsRow();
  if (!row) return;

  const td = document.createElement('td');
  const wrap = document.createElement('div');
  wrap.id = 'oracle-ext-fill-ai-btn-wrap';
  wrap.className = 'xeq p_AFTextOnly';
  wrap.setAttribute('role', 'presentation');
  wrap.setAttribute('title', 'Use AI to classify this expense type');

  const a = document.createElement('a');
  a.id = 'oracle-ext-fill-ai-btn';
  a.href = '#';
  a.className = 'xrg';
  a.setAttribute('role', 'button');

  a.addEventListener('click', async function(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
    const labelEl = a.querySelector('.xrk');
    if (labelEl) labelEl.textContent = 'Classifying...';
    wrap.classList.add('p_AFDisabled');
    wrap.style.pointerEvents = 'none';
    wrap.style.opacity = '0.7';
    try {
      await runFillWithAI();
    } finally {
      if (labelEl) labelEl.textContent = 'Fill with AI';
      wrap.classList.remove('p_AFDisabled');
      wrap.style.pointerEvents = '';
      wrap.style.opacity = '';
    }
  });

  const span = document.createElement('span');
  span.className = 'xrk';
  span.textContent = 'Fill with AI';
  a.appendChild(span);
  wrap.appendChild(a);
  td.appendChild(wrap);

  // Insert before the Apply Extension data button (or before Cancel)
  const applyBtnWrap = document.getElementById('oracle-ext-apply-data-btn-wrap');
  const applyTd = applyBtnWrap ? applyBtnWrap.closest('td') : null;
  if (applyTd && applyTd.parentElement === row) {
    row.insertBefore(td, applyTd);
  } else {
    const cancelWrap = row.querySelector('div[id*="CancelButton"]');
    const cancelTd = cancelWrap ? cancelWrap.closest('td') : null;
    if (cancelTd && cancelTd.parentElement === row) {
      row.insertBefore(td, cancelTd);
    } else {
      row.appendChild(td);
    }
  }
  console.log('Oracle Expenses: Fill with AI button injected');
}

// --- End Fill with AI ---

function findPageButtonsRow() {
  const table = document.querySelector('table[id*="buttonsPGL"]');
  if (!table) return null;
  return table.querySelector('tbody tr') || table.querySelector('tr');
}

function setInjectedButtonBusy(isBusy, labelEl, wrapperEl) {
  if (labelEl) {
    labelEl.textContent = isBusy ? 'Applying Extention data...' : 'Apply Extention data';
  }
  if (wrapperEl) {
    wrapperEl.classList.toggle('p_AFDisabled', !!isBusy);
    wrapperEl.setAttribute('aria-disabled', isBusy ? 'true' : 'false');
    wrapperEl.style.pointerEvents = isBusy ? 'none' : '';
    wrapperEl.style.opacity = isBusy ? '0.7' : '';
  }
}

function ensurePageWorldApplyRuntime() {
  if (document.getElementById('oracle-ext-page-runtime')) return;
  const script = document.createElement('script');
  script.id = 'oracle-ext-page-runtime';
  script.textContent = `
    (function() {
      if (window.__oracleExtApplyData) return;

      function wait(ms) { return new Promise(function(resolve) { setTimeout(resolve, ms); }); }
      function setFieldValue(el, value) {
        if (!el) return;
        el.focus();
        el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        setTimeout(function() { try { el.blur(); } catch (e) {} }, 100);
      }
      function findProjectInput() {
        var inputs = Array.prototype.slice.call(document.querySelectorAll('input[role="combobox"], input[type="text"]'));
        for (var i = 0; i < inputs.length; i++) {
          var inp = inputs[i];
          var id = inp.id || '';
          var name = inp.name || '';
          if (/project/i.test(id) || /project/i.test(name)) return inp;
          try {
            var descId = inp.getAttribute('aria-describedby');
            var ar = descId ? document.getElementById(descId) : null;
            if (ar && /project/i.test(ar.textContent || '')) return inp;
          } catch (e) {}
        }
        return null;
      }
      async function waitForProjectInput(timeoutMs) {
        var end = Date.now() + timeoutMs;
        while (Date.now() < end) {
          var input = findProjectInput();
          if (input) return input;
          await wait(150);
        }
        return null;
      }
      async function applyProjectWithRetries(value, maxAttempts) {
        if (!value) return false;
        var projectInput = await waitForProjectInput(5000);
        if (!projectInput) return false;
        for (var i = 1; i <= maxAttempts; i++) {
          setFieldValue(projectInput, value);
          await wait(300);
          if ((projectInput.value || '').trim() === (value || '').trim()) return true;
        }
        return false;
      }
      function findTypeSelect() {
        var sel = document.querySelector('select[name*="ExpenseTypeId"], select[id*="ExpenseTypeId"]');
        if (sel) return sel;
        var labels = Array.prototype.slice.call(document.querySelectorAll('label'));
        for (var i = 0; i < labels.length; i++) {
          var lbl = labels[i];
          if (/^\\s*Type\\s*$/i.test(lbl.textContent || '')) {
            var forId = lbl.getAttribute('for');
            if (forId) {
              var el = document.getElementById(forId);
              if (el && el.tagName === 'SELECT') return el;
            }
            var nearby = lbl.parentElement && lbl.parentElement.querySelector('select');
            if (nearby) return nearby;
          }
        }
        return null;
      }
      function findDescriptionTextarea() {
        var ta = document.querySelector('textarea[name*="Description"], textarea[id*="Description"]');
        if (ta) return ta;
        var labels = Array.prototype.slice.call(document.querySelectorAll('label'));
        for (var i = 0; i < labels.length; i++) {
          var lbl = labels[i];
          if (/^\\s*Description\\s*$/i.test(lbl.textContent || '')) {
            var forId = lbl.getAttribute('for');
            if (forId) {
              var el = document.getElementById(forId);
              if (el && el.tagName === 'TEXTAREA') return el;
            }
            var nearby = lbl.parentElement && lbl.parentElement.querySelector('textarea');
            if (nearby) return nearby;
          }
        }
        return null;
      }
      function findMerchantText() {
        var span = document.querySelector('span[id*="MerchantName::content"]');
        return span ? (span.textContent || '').trim() : '';
      }
      function applyTypeForRule(typeRegex) {
        var typeSel = findTypeSelect();
        if (!typeSel) return false;
        var cur = typeSel.value;
        if (cur && cur !== '0' && cur !== '' && cur !== '10') return false;
        var opts = Array.prototype.slice.call(typeSel.options || []);
        var opt = null;
        for (var i = 0; i < opts.length; i++) {
          var o = opts[i];
          if (typeRegex.test(o.text || '') || typeRegex.test(o.title || '')) { opt = o; break; }
        }
        if (!opt) return false;
        setFieldValue(typeSel, opt.value);
        return true;
      }

      window.__oracleExtApplyData = async function(btnEl) {
        var wrap = btnEl && btnEl.closest ? btnEl.closest('div') : null;
        var label = btnEl ? btnEl.querySelector('.xrk') : null;
        function setBusy(isBusy) {
          if (label) label.textContent = isBusy ? 'Applying Extention data...' : 'Apply Extention data';
          if (wrap) {
            wrap.classList.toggle('p_AFDisabled', !!isBusy);
            wrap.setAttribute('aria-disabled', isBusy ? 'true' : 'false');
            wrap.style.pointerEvents = isBusy ? 'none' : '';
            wrap.style.opacity = isBusy ? '0.7' : '';
          }
        }

        var settings = { defaultProject: '', autoUber: false, autoForeignFee: false };
        try {
          var raw = btnEl ? btnEl.getAttribute('data-oracle-ext-settings') : '';
          if (raw) settings = Object.assign(settings, JSON.parse(raw));
        } catch (e) {}

        try {
          setBusy(true);
          var merchantText = findMerchantText();
          var descTa = findDescriptionTextarea();
          var descText = descTa ? (descTa.value || '').trim() : '';

          var typeChanged = false;
          if (settings.autoUber && /uber/i.test(merchantText)) {
            typeChanged = applyTypeForRule(/taxi|uber/i) || typeChanged;
          }
          if (settings.autoForeignFee && /foreign.*transaction.*fee/i.test(descText)) {
            typeChanged = applyTypeForRule(/foreign.*transaction.*fee|foreign.*currency.*transaction/i) || typeChanged;
          }
          if (typeChanged) await wait(1200);

          if (settings.defaultProject) {
            await applyProjectWithRetries(settings.defaultProject, 5);
          }

          await wait(300);
          if (settings.autoUber && /uber/i.test(merchantText)) {
            var d = findDescriptionTextarea();
            if (d && !(d.value || '').trim()) {
              setFieldValue(d, 'Uber');
            }
          }
        } finally {
          setBusy(false);
        }
      };
    })();
  `;
  (document.documentElement || document.head || document.body).appendChild(script);
}

function updateInjectedButtonSettings(btn) {
  if (!btn) return;
  btn.setAttribute('data-oracle-ext-settings', JSON.stringify(cachedApplySettings));
}

function syncInjectedButtonSettings() {
  updateInjectedButtonSettings(document.getElementById('oracle-ext-apply-data-btn'));
}

function injectApplyButtonIntoPage() {
  const existingBtn = document.getElementById('oracle-ext-apply-data-btn');
  if (existingBtn) {
    const existingTd = existingBtn.closest('td');
    if (existingTd && existingTd.parentElement) {
      existingTd.remove();
    } else {
      existingBtn.remove();
    }
  }

  const row = findPageButtonsRow();
  if (!row) {
    console.log('Oracle Expenses: buttons row not found yet');
    return;
  }

  const td = document.createElement('td');
  const wrap = document.createElement('div');
  wrap.id = 'oracle-ext-apply-data-btn-wrap';
  wrap.className = 'xeq p_AFTextOnly';
  wrap.setAttribute('role', 'presentation');
  wrap.setAttribute('title', 'Apply extension data to this expense');

  const a = document.createElement('a');
  a.id = 'oracle-ext-apply-data-btn';
  a.href = '#';
  a.className = 'xrg';
  a.setAttribute('role', 'button');
  a.addEventListener('click', async function(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
    const labelEl = a.querySelector('.xrk');
    setInjectedButtonBusy(true, labelEl, wrap);
    try {
      // Refresh settings from storage if possible, otherwise use cached
      if (extensionApiAvailable) {
        try {
          const stored = await chrome.storage.local.get(['defaultProject', 'autoUber', 'autoForeignFee']);
          cachedApplySettings = {
            defaultProject: stored.defaultProject || cachedApplySettings.defaultProject,
            autoUber: !!stored.autoUber,
            autoForeignFee: !!stored.autoForeignFee
          };
        } catch (storageErr) {
          extensionApiAvailable = false;
        }
      }
      await runApplyAction({ ...cachedApplySettings });
    } finally {
      setInjectedButtonBusy(false, labelEl, wrap);
    }
  });

  const span = document.createElement('span');
  span.className = 'xrk';
  span.textContent = 'Apply Extention data';
  a.appendChild(span);

  wrap.appendChild(a);
  td.appendChild(wrap);
  const cancelWrap = row.querySelector('div[id*="CancelButton"]');
  const cancelTd = cancelWrap ? cancelWrap.closest('td') : null;
  if (cancelTd && cancelTd.parentElement === row) {
    row.insertBefore(td, cancelTd);
  } else {
    row.appendChild(td);
  }
  console.log('Oracle Expenses: page apply button injected');
}

let buttonInjectionObserverStarted = false;
let autoApplyProjectDebounceTimer = null;

function ensureButtonInjectionObserver() {
  if (buttonInjectionObserverStarted) return;
  buttonInjectionObserverStarted = true;

  const obs = new MutationObserver(() => {
    // [DISABLED] Apply Extension Data button — removed in favour of Fill with AI
    // if (!document.getElementById('oracle-ext-apply-data-btn')) {
    //   injectApplyButtonIntoPage();
    // }
    if (!document.getElementById('oracle-ext-fill-ai-btn')) {
      injectFillWithAIButton();
    }
    if (!document.getElementById('oracle-ext-load-all-items-link')) {
      injectLoadAllItemsLink();
    }
    if (!document.getElementById('oracle-ext-view-only-missing-btn')) {
      injectViewOnlyMissingButton();
    }
    if (!document.getElementById('oracle-ext-er-view-only-missing-btn')) {
      injectExpenseReportViewOnlyMissingButton();
    }
    if (!document.getElementById('oracle-ext-select-month-btn')) {
      injectSelectByMonthButton();
    }
    if (!document.getElementById('oracle-ext-search-input')) {
      injectSearchField();
    }
    if (!document.getElementById('oracle-ext-er-search-input')) {
      injectExpenseReportSearchField();
    }
    scheduleApplyViewOnlyMissingFilter();

    // Detect when Oracle PPR loads a new expense (e.g. next/prev navigation buttons).
    // A freshly rendered project input won't have dataset.defaultApplied set.
    // Debounce so we only trigger once after Oracle finishes re-rendering.
    const projInp = findProjectInput();
    if (projInp && !projInp.dataset.defaultApplied && !autoApplyProjectRunning) {
      clearTimeout(autoApplyProjectDebounceTimer);
      autoApplyProjectDebounceTimer = setTimeout(() => {
        tryAutoApplyDefaultProject().catch(() => {});
      }, 800);
    }
  });

  const root = document.documentElement || document.body;
  if (root) {
    obs.observe(root, { childList: true, subtree: true });
  }
}

// Guard — only one instance runs at a time. Reset on SPA navigation (locationchange).
let autoApplyProjectRunning = false;

// Auto-apply the saved default project when an expense detail page is detected.
// v2: single-attempt using setProjectViaLOV — no polling loop, no focus stealing.
// The MutationObserver re-triggers this (debounced) if Oracle PPR replaces the input node.
async function tryAutoApplyDefaultProject() {
  if (autoApplyProjectRunning) return;
  autoApplyProjectRunning = true;
  try {
    let defaultProject = cachedApplySettings.defaultProject || '';
    if (extensionApiAvailable) {
      try {
        const stored = await chrome.storage.local.get(['defaultProject']);
        defaultProject = (stored.defaultProject || defaultProject).trim();
        cachedApplySettings.defaultProject = defaultProject;
      } catch (e) {}
    }
    if (!defaultProject) return;

    // Wait up to 5 s for Oracle to render the project input.
    const inp = await waitForProjectInput(5000);
    if (!inp) return console.log('Oracle Expenses: auto-apply — project input not found');

    const val = (inp.value || '').trim();
    if (val !== '' && val !== defaultProject) {
      console.log('Oracle Expenses: project already set to "' + val + '" — skipping auto-apply');
      return;
    }
    if (val === defaultProject) return; // already applied and visible

    // Don't steal focus if the user is actively editing another field.
    const active = document.activeElement;
    if (active && active !== inp && !active.readOnly && !active.disabled &&
        (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
      console.log('Oracle Expenses: auto-apply deferred — user is editing another field');
      return;
    }

    // Give up on this DOM node after 3 failed attempts (prevents infinite re-tries on the
    // same element; the counter resets naturally when Oracle PPR replaces the node).
    const attempts = parseInt(inp.dataset.autoApplyAttempts || '0', 10);
    if (attempts >= 3) {
      console.log('Oracle Expenses: auto-apply giving up on this input node after 3 attempts');
      return;
    }
    inp.dataset.autoApplyAttempts = String(attempts + 1);

    const result = await setProjectViaLOV(inp, defaultProject);
    if (result !== 'failed') {
      inp.dataset.defaultApplied = '1';
      console.log('Oracle Expenses: auto-applied default project via', result, ':', defaultProject);
    } else {
      console.log('Oracle Expenses: auto-apply — setProjectViaLOV failed (attempt ' + (attempts + 1) + ')');
    }
  } finally {
    autoApplyProjectRunning = false;
  }
}

/* v1 tryAutoApplyDefaultProject — 15-second polling loop (kept for rollback)
async function tryAutoApplyDefaultProject() {
  if (autoApplyProjectRunning) return;
  autoApplyProjectRunning = true;
  try {
    let defaultProject = cachedApplySettings.defaultProject || '';
    if (extensionApiAvailable) {
      try {
        const stored = await chrome.storage.local.get(['defaultProject']);
        defaultProject = (stored.defaultProject || defaultProject).trim();
        cachedApplySettings.defaultProject = defaultProject;
      } catch (e) {}
    }
    if (!defaultProject) return;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const inp = findProjectInput();
      if (inp) {
        const val = (inp.value || '').trim();
        if (val !== '' && val !== defaultProject) {
          console.log('Oracle Expenses: project already set to "' + val + '" — skipping auto-apply');
          return;
        }
        if (val === defaultProject) return;
        const active = document.activeElement;
        if (active && active !== inp && !active.readOnly && !active.disabled &&
            (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
          await new Promise(r => setTimeout(r, 1000));
          continue;
        }
        inp.focus();
        inp.value = defaultProject;
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise(r => setTimeout(r, 600));
        if ((inp.value || '').trim() === defaultProject) {
          inp.dataset.defaultApplied = '1';
          setTimeout(() => { try { inp.blur(); } catch (e) {} }, 100);
          console.log('Oracle Expenses: auto-applied default project:', defaultProject);
          return;
        }
      }
      await new Promise(r => setTimeout(r, 1000));
    }
    console.log('Oracle Expenses: auto-apply project timed out after 15 s');
  } finally {
    autoApplyProjectRunning = false;
  }
}
*/

function bootstrapPageButtonInjection() {
  ensureButtonInjectionObserver();
  // Best effort pre-load of settings while extension API is valid.
  getStoredApplySettings().catch(() => {});
  // [DISABLED] injectApplyButtonIntoPage();
  injectFillWithAIButton();
  injectLoadAllItemsLink();
  injectViewOnlyMissingButton();
  injectExpenseReportViewOnlyMissingButton();
  injectSelectByMonthButton();
  injectSearchField();
  injectExpenseReportSearchField();
  // Oracle pages often render toolbar asynchronously; keep retrying briefly.
  [400, 1000, 2000, 4000, 8000, 12000].forEach((delay) => {
    setTimeout(() => {
      // [DISABLED] injectApplyButtonIntoPage();
      injectFillWithAIButton();
      injectLoadAllItemsLink();
      injectViewOnlyMissingButton();
      injectExpenseReportViewOnlyMissingButton();
      injectSelectByMonthButton();
      injectSearchField();
      injectExpenseReportSearchField();
      scheduleApplyViewOnlyMissingFilter();
    }, delay);
  });
  // Auto-apply default project once the detail page form is ready.
  // Delay gives Oracle time to render the form fields before we look for the project input.
  setTimeout(() => tryAutoApplyDefaultProject().catch(() => {}), 1500);
}

// Listen for messages from popup and storage updates while extension APIs are available.
try {
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.action === 'applyDefaultProject') {
      cachedApplySettings = {
        defaultProject: msg.value || cachedApplySettings.defaultProject,
        autoUber: !!msg.autoUber,
        autoForeignFee: !!msg.autoForeignFee
      };
      syncInjectedButtonSettings();
      // Fire-and-forget for popup UX: page overlay communicates progress.
      runApplyAction({
        defaultProject: msg.value,
        autoUber: msg.autoUber,
        autoForeignFee: msg.autoForeignFee
      }).catch((err) => {
        console.error('Oracle Expenses: popup apply failed', err);
      });
      sendResponse({ started: true });
      return false;
    } else if (msg && msg.action === 'loadAllItems') {
      loadAllExpenseItems().then(result => sendResponse(result));
      return true;  // keep channel open
    } else if (msg && msg.action === 'selectExpensesByMonth') {
      selectExpensesByMonth(msg.month)
        .then(result => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: err && err.message ? err.message : 'Unknown error' }));
      return true;  // keep channel open
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.defaultProject || changes.autoUber || changes.autoForeignFee)) {
      if (changes.defaultProject) cachedApplySettings.defaultProject = changes.defaultProject.newValue || '';
      if (changes.autoUber) cachedApplySettings.autoUber = !!changes.autoUber.newValue;
      if (changes.autoForeignFee) cachedApplySettings.autoForeignFee = !!changes.autoForeignFee.newValue;
      syncInjectedButtonSettings();
    }
  });
} catch (e) {
  extensionApiAvailable = false;
  console.warn('Oracle Expenses: extension APIs unavailable in this context', e);
}

// Try to apply on initial load (wait briefly for dynamic UI)
// Hook history API so SPA navigations trigger re-checks
(function() {
  const _push = history.pushState;
  const _replace = history.replaceState;
  history.pushState = function() { _push.apply(this, arguments); window.dispatchEvent(new Event('locationchange')); };
  history.replaceState = function() { _replace.apply(this, arguments); window.dispatchEvent(new Event('locationchange')); };
  window.addEventListener('popstate', () => window.dispatchEvent(new Event('locationchange')));
})();

bootstrapPageButtonInjection();
window.addEventListener('DOMContentLoaded', bootstrapPageButtonInjection);
window.addEventListener('load', bootstrapPageButtonInjection);

window.addEventListener('locationchange', () => {
  console.log('Oracle Expenses: locationchange detected');
  // Reset the auto-apply guard and search state so the new page gets a fresh run.
  autoApplyProjectRunning = false;
  searchQuery = '';
  clearTimeout(searchDebounceTimer);
  setTimeout(() => {
    ensureButtonInjectionObserver();
    // [DISABLED] injectApplyButtonIntoPage();
    injectFillWithAIButton();
    injectLoadAllItemsLink();
    injectViewOnlyMissingButton();
    injectExpenseReportViewOnlyMissingButton();
    injectSelectByMonthButton();
    injectSearchField();
    injectExpenseReportSearchField();
    scheduleApplyViewOnlyMissingFilter();
  }, 300);
  // Auto-apply default project on SPA navigation to a detail page.
  setTimeout(() => tryAutoApplyDefaultProject().catch(() => {}), 1500);
});
