/**
 * UnlockMyCeler - RPA Engine with Live Visual Mouse & Soft-Fail Skipping
 */

(function () {
  let isRunning = false;
  let isTraining = false;
  let recordedSteps = [];
  let savedProfile = [];

  const DEFAULT_TIMEOUTS = {
    firstLoadMs: 10000,
    decisionMs: 10000,
    recordAnywayMs: 5000
  };

  let timeouts = { ...DEFAULT_TIMEOUTS };

  const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

  function normalizeText(str = '') {
    return str
      .replace(/\s+/g, ' ')
      .replace(/\b\d+\s+to\s+settle\b/gi, '')
      .trim()
      .toLowerCase();
  }

  function sanitizeTimeout(val, fallback = 10000) {
    const parsed = parseInt(val, 10);
    if (Number.isNaN(parsed) || parsed < 500) return fallback;
    return Math.min(parsed, 120000);
  }

  // --- DYNAMIC DOM WAITERS ---

  function waitForElement(selector, timeout = 10000) {
    const startTime = Date.now();
    return new Promise((resolve, reject) => {
      const interval = setInterval(() => {
        const el = document.querySelector(selector);
        if (el && el.offsetParent !== null) {
          clearInterval(interval);
          resolve(el);
        } else if (Date.now() - startTime > timeout) {
          clearInterval(interval);
          reject(new Error(`Timeout waiting for "${selector}"`));
        }
      }, 50);
    });
  }

  function waitForElementByText(selector, text, timeout = 10000) {
    const startTime = Date.now();
    const targetNorm = normalizeText(text);

    return new Promise((resolve, reject) => {
      const interval = setInterval(() => {
        const elements = Array.from(document.querySelectorAll(selector));
        const target = elements.find((el) => {
          if (el.offsetParent === null) return false;
          const raw = el.textContent.trim().toLowerCase();
          const norm = normalizeText(el.textContent);
          return raw.includes(text.toLowerCase()) || (targetNorm && norm.includes(targetNorm));
        });

        if (target) {
          clearInterval(interval);
          resolve(target);
        } else if (Date.now() - startTime > timeout) {
          clearInterval(interval);
          reject(new Error(`Timeout waiting for text: "${text}"`));
        }
      }, 50);
    });
  }

  function waitForMultipleTexts(selector, texts, timeout = 10000) {
    const startTime = Date.now();
    return new Promise((resolve, reject) => {
      const interval = setInterval(() => {
        const elements = Array.from(document.querySelectorAll(selector));
        for (let text of texts) {
          const target = elements.find(
            el => el.textContent.trim().toLowerCase().includes(text.toLowerCase()) && el.offsetParent !== null
          );
          if (target) {
            clearInterval(interval);
            resolve({ element: target, textFound: text });
            return;
          }
        }
        if (Date.now() - startTime > timeout) {
          clearInterval(interval);
          reject(new Error(`Timeout waiting for buttons: ${texts.join(' or ')}`));
        }
      }, 50);
    });
  }

  function waitForDisappear(selector, timeout = 10000) {
    const startTime = Date.now();
    return new Promise((resolve, reject) => {
      const interval = setInterval(() => {
        const el = document.querySelector(selector);
        if (!el) {
          clearInterval(interval);
          resolve(true);
        } else if (Date.now() - startTime > timeout) {
          clearInterval(interval);
          reject(new Error(`Timeout waiting for "${selector}" to disappear`));
        }
      }, 50);
    });
  }

  function waitForQueueRefresh(previousCount, timeout = 15000) {
    const startTime = Date.now();
    return new Promise((resolve, reject) => {
      const interval = setInterval(() => {
        const currentCount = getValidCards().length;
        if (currentCount < previousCount) {
          clearInterval(interval);
          resolve(true);
        } else if (Date.now() - startTime > timeout) {
          clearInterval(interval);
          reject(new Error("Timeout waiting for grid to refresh"));
        }
      }, 100);
    });
  }

  function getValidCards() {
    const badges = document.querySelectorAll('.apv-qitem__no');
    return Array.from(badges)
      .map(badge => badge.closest('.apv-qitem__head') || badge.closest('.apv-qitem'))
      .filter(Boolean);
  }

  function findDecisionTarget() {
    const pop = document.querySelector('.apv-qpop');
    if (!pop) return null;

    const candidates = Array.from(
      pop.querySelectorAll('button, [role="button"], .apv-step, [class*="step"], [class*="tab"], [class*="card"], div, span')
    ).filter((el) => {
      if (el.offsetParent === null) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0 || rect.width > pop.clientWidth * 0.7) return false;
      const text = normalizeText(el.textContent);
      return text === 'decision' || text.startsWith('decision ');
    });

    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return (ra.width * ra.height) - (rb.width * rb.height);
    });

    const best = candidates[0];
    const cardParent = best.closest('button, [role="button"], .apv-step, [class*="card"], [class*="tab"]');
    if (cardParent) {
      const pr = cardParent.getBoundingClientRect();
      if (pr.width <= pop.clientWidth * 0.5 && pr.height < 220) {
        return cardParent;
      }
    }
    return best;
  }

  // --- BLOOM LEVEL AUTO-SELECTION (SETTER CHOICE) ---

  function extractSetterBloomChoice(labelText = '') {
    const parenMatch = labelText.match(/bloom level you confirm\s*\(([^)]+)\)/i);
    const scope = parenMatch ? parenMatch[1] : labelText;
    const setterMatch = scope.match(
      /(?:the\s+)?setter\s+(?:chose|selected|chooses|selects)\s+([a-z0-9\s-]+?)(?=\s*(?:;|,|\bai\b|$))/i
    );
    return setterMatch ? setterMatch[1].trim() : null;
  }

  function findBloomConfirmSelect() {
    const pop = document.querySelector('.apv-qpop');
    if (!pop) return null;

    const selects = Array.from(pop.querySelectorAll('select')).filter(s => s.offsetParent !== null);
    for (const sel of selects) {
      let container = sel.parentElement;
      for (let depth = 0; depth < 4 && container && container !== pop; depth++) {
        const text = (container.textContent || '').replace(/\s+/g, ' ').trim();
        if (/bloom level you confirm/i.test(text)) {
          const setterChoice = extractSetterBloomChoice(text);
          if (setterChoice) {
            return { select: sel, setterChoice };
          }
        }
        container = container.parentElement;
      }
    }
    return null;
  }

  async function autoSelectSetterBloomLevel() {
    const found = findBloomConfirmSelect();
    if (!found) return;

    const { select: sel, setterChoice } = found;
    const targetNorm = setterChoice.toLowerCase();
    const matchedOpt = Array.from(sel.options).find(
      o => o.text.trim().toLowerCase() === targetNorm || o.value.trim().toLowerCase() === targetNorm
    );

    if (!matchedOpt) {
      logMessage(`Setter chose "${setterChoice}", but option not found in Bloom dropdown.`, 'warn');
      return;
    }

    if (sel.value !== matchedOpt.value) {
      await moveMouseAndClick(sel, false);
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
      nativeSetter.call(sel, matchedOpt.value);
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(250);
    }

    logMessage(`Auto-selected Bloom (Setter): ${matchedOpt.text.trim()}`, 'success');
  }

  // --- VISUAL MOUSE ENGINE ---

  function injectFakeMouse() {
    if (document.getElementById('celer-fake-mouse')) return;

    const mouse = document.createElement('div');
    mouse.id = 'celer-fake-mouse';
    mouse.style.position = 'fixed';
    mouse.style.width = '24px';
    mouse.style.height = '24px';
    mouse.style.backgroundImage = 'url(\'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path d="M7 2l12 11.2h-5.8l3.3 7.3-2.2.9-3.2-7.4-4.4 4.8z" stroke="white" stroke-width="1.5" fill="black"/></svg>\')';
    mouse.style.backgroundSize = 'contain';
    mouse.style.backgroundRepeat = 'no-repeat';
    mouse.style.zIndex = '9999999';
    mouse.style.pointerEvents = 'none';
    mouse.style.transition = 'top 0.4s ease-in-out, left 0.4s ease-in-out';
    mouse.style.left = '50%';
    mouse.style.top = '50%';
    mouse.style.display = 'none';
    document.body.appendChild(mouse);

    const effect = document.createElement('div');
    effect.id = 'celer-click-effect';
    effect.style.position = 'fixed';
    effect.style.width = '30px';
    effect.style.height = '30px';
    effect.style.border = '3px solid rgba(14, 102, 148, 0.8)';
    effect.style.backgroundColor = 'rgba(14, 102, 148, 0.2)';
    effect.style.borderRadius = '50%';
    effect.style.zIndex = '9999998';
    effect.style.pointerEvents = 'none';
    effect.style.transform = 'scale(0)';
    effect.style.opacity = '0';
    document.body.appendChild(effect);
  }

  async function moveMouseAndClick(element, triggerNativeClick = true) {
    const mouse = document.getElementById('celer-fake-mouse');
    const effect = document.getElementById('celer-click-effect');

    if (!element) return;

    if (!mouse || !effect) {
      if (triggerNativeClick) element.click();
      return;
    }

    mouse.style.display = 'block';

    const rectBefore = element.getBoundingClientRect();
    const isOffscreen =
      rectBefore.top < 0 ||
      rectBefore.bottom > window.innerHeight ||
      rectBefore.left < 0 ||
      rectBefore.right > window.innerWidth;

    if (isOffscreen) {
      element.scrollIntoView({ behavior: 'auto', block: 'nearest' });
      await sleep(150);
    }

    const rect = element.getBoundingClientRect();
    const targetX = rect.left + (rect.width / 2);
    const targetY = rect.top + (rect.height / 2);

    mouse.style.left = `${targetX}px`;
    mouse.style.top = `${targetY}px`;

    await sleep(400);

    effect.style.left = `${targetX - 15}px`;
    effect.style.top = `${targetY - 15}px`;

    effect.style.transition = 'none';
    effect.style.transform = 'scale(0)';
    effect.style.opacity = '1';

    void effect.offsetWidth;

    effect.style.transition = 'transform 0.3s ease-out, opacity 0.3s ease-out';
    effect.style.transform = 'scale(1.5)';
    effect.style.opacity = '0';

    await sleep(150);

    if (triggerNativeClick) {
      const eventInit = { bubbles: true, cancelable: true, view: window, clientX: targetX, clientY: targetY };
      element.dispatchEvent(new PointerEvent('pointerdown', eventInit));
      element.dispatchEvent(new MouseEvent('mousedown', eventInit));
      element.dispatchEvent(new PointerEvent('pointerup', eventInit));
      element.dispatchEvent(new MouseEvent('mouseup', eventInit));
      element.click();
    }
  }

  // --- HUD DRAG LOGIC ---

  function makeDraggable(element, handle) {
    let isDragging = false;
    let startX, startY, initialLeft, initialTop;

    handle.addEventListener('mousedown', (e) => {
      if (e.target.closest('button, input')) return;
      isDragging = true;
      handle.style.cursor = 'grabbing';

      const rect = element.getBoundingClientRect();
      initialLeft = rect.left;
      initialTop = rect.top;
      startX = e.clientX;
      startY = e.clientY;

      element.style.bottom = 'auto';
      element.style.right = 'auto';
      element.style.left = initialLeft + 'px';
      element.style.top = initialTop + 'px';
      element.style.margin = '0';

      e.preventDefault();
    });

    document.addEventListener('mousemove', (e) => {
      if (!isDragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      element.style.left = (initialLeft + dx) + 'px';
      element.style.top = (initialTop + dy) + 'px';
    });

    document.addEventListener('mouseup', () => {
      isDragging = false;
      handle.style.cursor = 'grab';
    });
  }

  // --- TIMEOUT SETTINGS LOGIC ---

  function syncTimeoutInputs() {
    const firstLoadInput = document.getElementById('hud-timeout-first-load');
    const decisionInput = document.getElementById('hud-timeout-decision');
    const recordAnywayInput = document.getElementById('hud-timeout-record-anyway');
    if (firstLoadInput) firstLoadInput.value = String(timeouts.firstLoadMs);
    if (decisionInput) decisionInput.value = String(timeouts.decisionMs);
    if (recordAnywayInput) recordAnywayInput.value = String(timeouts.recordAnywayMs);
  }

  function loadTimeouts() {
    chrome.storage.local.get(['celerTimeouts'], (result) => {
      if (result.celerTimeouts) {
        timeouts = {
          firstLoadMs: sanitizeTimeout(result.celerTimeouts.firstLoadMs, DEFAULT_TIMEOUTS.firstLoadMs),
          decisionMs: sanitizeTimeout(result.celerTimeouts.decisionMs, DEFAULT_TIMEOUTS.decisionMs),
          recordAnywayMs: sanitizeTimeout(result.celerTimeouts.recordAnywayMs, DEFAULT_TIMEOUTS.recordAnywayMs)
        };
      } else {
        timeouts = { ...DEFAULT_TIMEOUTS };
      }
      syncTimeoutInputs();
    });
  }

  function saveTimeoutsFromUI() {
    const firstLoadInput = document.getElementById('hud-timeout-first-load');
    const decisionInput = document.getElementById('hud-timeout-decision');
    const recordAnywayInput = document.getElementById('hud-timeout-record-anyway');

    timeouts = {
      firstLoadMs: sanitizeTimeout(firstLoadInput?.value, DEFAULT_TIMEOUTS.firstLoadMs),
      decisionMs: sanitizeTimeout(decisionInput?.value, DEFAULT_TIMEOUTS.decisionMs),
      recordAnywayMs: sanitizeTimeout(recordAnywayInput?.value, DEFAULT_TIMEOUTS.recordAnywayMs)
    };

    syncTimeoutInputs();
    chrome.storage.local.set({ celerTimeouts: timeouts }, () => {
      logMessage(
        `Timeouts saved: Load=${timeouts.firstLoadMs}ms, Decision=${timeouts.decisionMs}ms, RecordAnyway=${timeouts.recordAnywayMs}ms`,
        'success'
      );
    });
  }

  function toggleTimeoutPanel() {
    const panel = document.getElementById('hud-timeout-panel');
    if (!panel) return;
    const isHidden = panel.style.display === 'none';
    panel.style.display = isHidden ? 'block' : 'none';
    if (isHidden) syncTimeoutInputs();
  }

  // --- HUD INJECTION & LOGIC ---

  function injectHUD() {
    if (document.getElementById('auto-approver-hud')) return;

    try {
      const videoUrl = chrome.runtime.getURL('logo.mp4');

      const hud = document.createElement('div');
      hud.id = 'auto-approver-hud';
      hud.innerHTML = `
        <div id="hud-header" style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; cursor:grab; padding-bottom:6px; border-bottom:1px solid #f1f5f9;">
          <div style="display:flex; align-items:center; gap:6px;">
            <span style="color:#94a3b8; font-size:14px; user-select:none;">⣿</span>
            <span style="font-weight:800; font-size:14px; color:#0f172a; user-select:none;">⚡ UnlockMyCeler</span>
          </div>
          <div style="display:flex; align-items:center; gap:6px;">
            <button id="hud-timeout-toggle" title="Edit Timeouts" style="background:#f1f5f9; color:#334155; border:1px solid #cbd5e1; border-radius:999px; font-size:10px; font-weight:700; padding:3px 8px; cursor:pointer;">
              ⏱ Timeouts
            </button>
            <span id="hud-badge" style="background:#e0f2fe; color:#0b5a83; font-size:11px; font-weight:700; padding:3px 9px; border-radius:999px;">Checking...</span>
          </div>
        </div>

        <div id="hud-timeout-panel" style="display:none; background:#f8fafc; border:1px solid #cbd5e1; border-radius:10px; padding:8px; margin-bottom:10px;">
          <div style="font-size:10px; font-weight:700; color:#334155; margin-bottom:6px;">Custom Timeouts (ms)</div>
          <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:6px; margin-bottom:6px;">
            <label style="display:flex; flex-direction:column; gap:2px; font-size:10px; color:#475569; font-weight:600;">
              First Load
              <input id="hud-timeout-first-load" type="number" min="500" max="120000" step="500" value="${DEFAULT_TIMEOUTS.firstLoadMs}" style="width:100%; box-sizing:border-box; border:1px solid #cbd5e1; border-radius:6px; padding:4px 6px; font-size:11px; color:#0f172a; background:#fff;" />
            </label>
            <label style="display:flex; flex-direction:column; gap:2px; font-size:10px; color:#475569; font-weight:600;">
              Decision Click
              <input id="hud-timeout-decision" type="number" min="500" max="120000" step="500" value="${DEFAULT_TIMEOUTS.decisionMs}" style="width:100%; box-sizing:border-box; border:1px solid #cbd5e1; border-radius:6px; padding:4px 6px; font-size:11px; color:#0f172a; background:#fff;" />
            </label>
            <label style="display:flex; flex-direction:column; gap:2px; font-size:10px; color:#475569; font-weight:600;">
              Record Anyway
              <input id="hud-timeout-record-anyway" type="number" min="500" max="120000" step="500" value="${DEFAULT_TIMEOUTS.recordAnywayMs}" style="width:100%; box-sizing:border-box; border:1px solid #cbd5e1; border-radius:6px; padding:4px 6px; font-size:11px; color:#0f172a; background:#fff;" />
            </label>
          </div>
          <button id="hud-save-timeouts-btn" style="width:100%; background:#0f172a; color:#fff; border:none; border-radius:6px; padding:5px 0; font-size:10px; font-weight:700; cursor:pointer;">
            Save Timeouts
          </button>
        </div>

        <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px; padding:8px; text-align:center; margin-bottom:10px; overflow:hidden;">
          <video src="${videoUrl}" autoplay loop muted playsinline style="width: 100%; max-height: 110px; object-fit: contain; border-radius: 6px;" onerror="this.style.display='none';"></video>
        </div>

        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
          <div id="hud-status" style="font-size:11px; color:#475569; font-weight:600;">Scanning page...</div>
          <div id="hud-step-text" style="font-size:10px; color:#94a3b8; font-weight:700;">Profile: None</div>
        </div>

        <div id="hud-logs" style="background:#0f172a; color:#38bdf8; font-family:monospace; font-size:10px; border-radius:8px; padding:8px; height:70px; overflow-y:auto; margin-bottom:12px; display:flex; flex-direction:column; gap:3px;">
          <div style="color:#94a3b8;">[UnlockMyCeler] Initialized securely.</div>
        </div>

        <div style="display:flex; gap:6px;">
          <button id="hud-train-btn" style="flex:1; background:#f59e0b; color:#fff; border:none; border-radius:8px; padding:9px 0; font-size:12px; font-weight:700; cursor:pointer; transition:all 0.2s;">
            Train Profile
          </button>
          <button id="hud-run-btn" style="flex:1; background:#cbd5e1; color:#fff; border:none; border-radius:8px; padding:9px 0; font-size:12px; font-weight:700; cursor:not-allowed;" disabled>
            Run Loop
          </button>
        </div>
      `;

      Object.assign(hud.style, {
        position: 'fixed',
        bottom: '24px',
        right: '24px',
        width: '310px',
        backgroundColor: '#ffffff',
        border: '1px solid #cbd5e1',
        borderRadius: '16px',
        padding: '14px',
        boxShadow: '0 20px 35px -5px rgba(15, 23, 42, 0.2)',
        zIndex: '999999',
        fontFamily: 'Poppins, system-ui, sans-serif'
      });

      document.body.appendChild(hud);

      const header = document.getElementById('hud-header');
      makeDraggable(hud, header);

      document.getElementById('hud-timeout-toggle').addEventListener('click', toggleTimeoutPanel);
      document.getElementById('hud-save-timeouts-btn').addEventListener('click', saveTimeoutsFromUI);
      document.getElementById('hud-train-btn').addEventListener('click', toggleTraining);
      document.getElementById('hud-run-btn').addEventListener('click', toggleAutomation);

      injectFakeMouse();
      loadTimeouts();
      loadProfile();
      setupQueueObserver();

    } catch (err) {
      console.error("HUD Injection Error:", err);
    }
  }

  function logMessage(msg, type = 'info') {
    const logsContainer = document.getElementById('hud-logs');
    if (!logsContainer) return;
    const colorMap = { info: '#38bdf8', success: '#4ade80', error: '#f87171', warn: '#fbbf24' };
    const logLine = document.createElement('div');
    logLine.style.color = colorMap[type] || '#38bdf8';
    logLine.style.wordBreak = 'break-word';
    logLine.textContent = `> ${msg}`;
    logsContainer.appendChild(logLine);
    logsContainer.scrollTop = logsContainer.scrollHeight;
  }

  // --- STATE MANAGEMENT ---

  function updateHUDState(status, logType = 'info') {
    const statusEl = document.getElementById('hud-status');
    const stepTextEl = document.getElementById('hud-step-text');
    if (statusEl) statusEl.textContent = status;
    if (stepTextEl) stepTextEl.textContent = savedProfile.length > 0 ? `Profile: ${savedProfile.length} steps` : 'Profile: None';
    if (status) logMessage(status, logType);
  }

  function updateQueueState() {
    if (isRunning || isTraining) return;

    const badgeEl = document.getElementById('hud-badge');
    const runBtn = document.getElementById('hud-run-btn');
    const validCards = getValidCards();
    const isLoading = document.querySelector('.spinner') || document.body.innerText.includes('Loading...');

    if (badgeEl) badgeEl.textContent = `${validCards.length} in queue`;

    if (isLoading || validCards.length === 0 || savedProfile.length === 0) {
      if (runBtn) {
        runBtn.disabled = true;
        runBtn.style.background = '#cbd5e1';
        runBtn.style.cursor = 'not-allowed';
      }
    } else {
      if (runBtn) {
        runBtn.disabled = false;
        runBtn.style.background = '#0e6694';
        runBtn.style.cursor = 'pointer';
      }
    }
  }

  function setupQueueObserver() {
    updateQueueState();
    let timeoutId = null;
    const observer = new MutationObserver(() => {
      if (timeoutId) clearTimeout(timeoutId);
      timeoutId = setTimeout(updateQueueState, 150);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // --- PROFILING & TRAINING MODE ---

  function loadProfile() {
    chrome.storage.local.get(['celerProfile'], (result) => {
      if (result.celerProfile && result.celerProfile.length > 0) {
        savedProfile = result.celerProfile;
        updateHUDState(`Loaded saved profile.`, 'success');
        updateQueueState();
      }
    });
  }

  function toggleTraining() {
    const trainBtn = document.getElementById('hud-train-btn');
    if (isTraining) {
      isTraining = false;
      trainBtn.textContent = 'Train Profile';
      trainBtn.style.background = '#f59e0b';

      document.removeEventListener('click', recordClick, true);
      document.removeEventListener('change', recordChange, true);

      if (recordedSteps.length > 0) {
        chrome.storage.local.set({ celerProfile: recordedSteps }, () => {
          savedProfile = [...recordedSteps];
          updateHUDState('Profile saved securely.', 'success');
          updateQueueState();
        });
      } else {
        updateHUDState('Training cancelled (no steps).', 'warn');
      }
    } else {
      isTraining = true;
      recordedSteps = [];
      trainBtn.textContent = 'Save Profile';
      trainBtn.style.background = '#10b981';

      updateHUDState('Recording... Process 1 question.', 'warn');
      document.addEventListener('click', recordClick, true);
      document.addEventListener('change', recordChange, true);
    }
  }

  function getResilientSelector(el) {
    if (el.tagName === 'SELECT') return { type: 'select', value: '' };
    if (el.closest('.apv-qitem__head') || el.closest('.apv-qitem__no')) return { type: 'card', value: 'Q-Card' };

    const stepCard = el.closest('.apv-qpop .apv-step, .apv-qpop [role="button"], .apv-qpop button');
    const target = stepCard || el;
    const cleanText = normalizeText(target.textContent);

    if (cleanText.startsWith('decision')) {
      return { type: 'text', value: 'Decision' };
    }

    const text = target.textContent.replace(/\s+/g, ' ').trim();
    if (text && text.length < 40) return { type: 'text', value: text };

    return null;
  }

  function recordClick(e) {
    if (!isTraining || e.target.closest('#auto-approver-hud')) return;
    if (e.target.tagName === 'OPTION') return;

    const selector = getResilientSelector(e.target);
    if (selector) {
      recordedSteps.push({ action: 'click', type: selector.type, value: selector.value });
      logMessage(`Recorded: Click [${selector.value}]`, 'info');
    }
  }

  function recordChange(e) {
    if (!isTraining || e.target.tagName !== 'SELECT') return;
    const selectedText = e.target.options[e.target.selectedIndex].text.trim();

    if (['Yes', 'No', 'N/A'].includes(selectedText)) {
      logMessage(`Ignored table select. Will auto-fill during loop.`, 'warn');
      return;
    }

    const parentBlock = e.target.closest('div, section, form, .apv-qpop') || e.target.parentElement;
    if (parentBlock && /bloom level you confirm/i.test(parentBlock.textContent)) {
      logMessage(`Ignored Bloom confirm select. Will auto-select from setter.`, 'warn');
      return;
    }

    recordedSteps.push({ action: 'select', type: 'select', value: selectedText });
    logMessage(`Recorded: Select [${selectedText}]`, 'info');
  }

  // --- AUTOMATION PLAYBACK ---

  async function clickDecisionTabOncePopupOpens() {
    updateHUDState(`Waiting for popup (${timeouts.firstLoadMs}ms)...`, 'info');
    await waitForElement('.apv-qpop', timeouts.firstLoadMs);
    await sleep(350);

    updateHUDState(`Waiting for Decision (${timeouts.decisionMs}ms)...`, 'info');
    const startTime = Date.now();
    let targetEl = null;

    while (Date.now() - startTime < timeouts.decisionMs) {
      targetEl = findDecisionTarget();
      if (targetEl) break;
      await sleep(60);
    }

    if (!targetEl) {
      throw new Error('Timeout waiting for Decision tab');
    }

    logMessage('Clicking Decision tab...', 'info');
    await moveMouseAndClick(targetEl);
    await sleep(500);
  }

  async function processSingleQuestion() {
    const initialCardCount = getValidCards().length;

    // 1. Open question card (standard 10000ms timeout)
    const qBadge = await waitForElement('.apv-qitem__no', 10000);
    const clickArea = qBadge.closest('.apv-qitem__head') || qBadge.closest('.apv-qitem');
    updateHUDState('Opening question...', 'info');
    await moveMouseAndClick(clickArea);

    // 2. Wait for initial popup load + Decision click using custom timeouts
    await clickDecisionTabOncePopupOpens();

    // 3. Execute recorded profile steps (skipping duplicate initial card / Decision clicks)
    for (let i = 0; i < savedProfile.length; i++) {
      const step = savedProfile[i];

      if (i === 0 && step.action === 'click' && step.type === 'card') {
        continue;
      }
      if (
        step.action === 'click' &&
        step.type === 'text' &&
        normalizeText(step.value).startsWith('decision')
      ) {
        continue;
      }

      const isDoneStep =
        step.action === 'click' &&
        step.type === 'text' &&
        step.value.trim().toLowerCase() === 'done';

      updateHUDState(`Executing step ${i + 1}/${savedProfile.length}...`, 'info');

      try {
        if (step.action === 'click') {
          if (step.type === 'card') {
            const nextBadge = await waitForElement('.apv-qitem__no', 10000);
            const nextCard = nextBadge.closest('.apv-qitem__head') || nextBadge.closest('.apv-qitem');
            await moveMouseAndClick(nextCard);
          } else if (step.type === 'text') {
            if (step.value.toLowerCase() === 'record the decision anyway') {
              const result = await waitForMultipleTexts(
                '.apv-qpop button, .apv-qpop div[role="button"], .apv-qpop .apv-step',
                [step.value, 'Done'],
                timeouts.recordAnywayMs
              );
              await moveMouseAndClick(result.element);

              if (result.textFound.toLowerCase() === 'done') {
                logMessage('Warning skipped. Clicked Done directly.', 'info');
                if (i + 1 < savedProfile.length && savedProfile[i + 1].value.toLowerCase() === 'done') {
                  i++;
                }
              }
            } else {
              const stepTimeout = isDoneStep ? timeouts.firstLoadMs : 5000;
              const btn = await waitForElementByText(
                '.apv-qpop button, .apv-qpop div[role="button"], .apv-qpop .apv-step',
                step.value,
                stepTimeout
              );
              await moveMouseAndClick(btn);
            }
          }
          await sleep(400);

        } else if (step.action === 'select') {
          await sleep(250);
          await autoSelectSetterBloomLevel();
          const allSelects = Array.from(document.querySelectorAll('.apv-qpop select'));
          let mainSelectFound = false;

          for (const sel of allSelects) {
            const targetOpt = Array.from(sel.options).find(o => o.text.trim() === step.value);

            if (targetOpt) {
              await moveMouseAndClick(sel, false);
              const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
              nativeSetter.call(sel, targetOpt.value);
              sel.dispatchEvent(new Event('change', { bubbles: true }));
              mainSelectFound = true;
            } else {
              const yesOpt = Array.from(sel.options).find(o => o.text.trim() === 'Yes');
              if (yesOpt && sel.value !== yesOpt.value) {
                await moveMouseAndClick(sel, false);
                const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
                nativeSetter.call(sel, yesOpt.value);
                sel.dispatchEvent(new Event('change', { bubbles: true }));
              }
            }
          }

          if (!mainSelectFound) {
            logMessage(`Skipped optional dropdown: ${step.value}`, 'warn');
          } else {
            await sleep(350);
          }
        }
      } catch (err) {
        if (isDoneStep) {
          throw err;
        }
        logMessage(`Skipped optional step: ${step.value || step.type}`, 'warn');
      }
    }

    updateHUDState('Waiting for modal to close...', 'info');
    await waitForDisappear('.apv-qpop', timeouts.firstLoadMs);

    logMessage('Syncing with server...', 'info');
    await waitForQueueRefresh(initialCardCount, timeouts.firstLoadMs);
    await sleep(250);
    logMessage('Question cleared from queue!', 'success');
  }

  async function toggleAutomation() {
    const runBtn = document.getElementById('hud-run-btn');
    if (isRunning) {
      isRunning = false;
      runBtn.textContent = 'Run Loop';
      runBtn.style.background = '#0e6694';
      updateHUDState('Automation paused.', 'warn');

      const mouse = document.getElementById('celer-fake-mouse');
      if (mouse) mouse.style.display = 'none';

      updateQueueState();
      return;
    }

    isRunning = true;
    runBtn.textContent = 'Stop Loop';
    runBtn.style.background = '#dc2626';
    updateHUDState('Automation loop started.', 'info');

    while (isRunning) {
      try {
        const validCards = getValidCards();
        if (validCards.length === 0) {
          updateHUDState('All questions completed! 🎉', 'success');
          toggleAutomation();
          break;
        }
        await processSingleQuestion();
      } catch (err) {
        console.error('Playback error:', err);
        updateHUDState(`Error: ${err.message}`, 'error');
        toggleAutomation();
        break;
      }
    }
  }

  if (document.body) injectHUD();
  else document.addEventListener('DOMContentLoaded', injectHUD);

  document.addEventListener('START_APPROVAL_AUTOMATION', () => {
    if (!isRunning && savedProfile.length > 0) toggleAutomation();
  });
})();