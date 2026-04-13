/**
 * Content script: Twitch channel page (*.twitch.tv).
 *
 * Три независимые настройки из chrome.storage.local:
 * - autoCollectEnabled — бонусы (MutationObserver + интервал 30 с)
 * - tabMuteEnabled — chrome.tabs.update({ muted }) через service worker
 * - lowQualityEnabled — минимальное качество при открытии вкладки и при смене чекбокса; при выключении — «Авто»
 *
 * Важно: Twitch часто держит в DOM скрытые копии меню качества — везде используются
 * только ВИДИМЫЕ узлы (см. isQualityOptionElementVisible).
 */
(function () {
  'use strict';

  // --- Ключи storage (должны совпадать с popup.js) ---
  const KEY_AUTO = 'autoCollectEnabled';
  const KEY_TAB_MUTE = 'tabMuteEnabled';
  const KEY_LOW_QUALITY = 'lowQualityEnabled';
  const STORAGE_KEYS = [KEY_AUTO, KEY_TAB_MUTE, KEY_LOW_QUALITY];

  const PERIODIC_MS = 30000;
  const CHAT_POLL_MS = 1000;
  const CHAT_POLL_MAX = 60;
  const QUALITY_WAIT_LIST_MS = 3200;
  const QUALITY_WAIT_LIST_MS_LONG = 4500;
  const QUALITY_OPEN_SETTINGS_MS = 450;
  const QUALITY_AFTER_LOAD_MS = 500;
  const QUALITY_RECOVER_STEP_MS = 550;
  const QUALITY_POLL_MS = 120;
  /** Антидребезг при двойном срабатывании storage (мс). */
  const QUALITY_THROTTLE_MS = 1500;

  /** Текущие флаги (синхронизируются в начале syncFromStorage). */
  let settings = { auto: false, mute: false, quality: false };

  let chatObserver = null;
  let periodicId = null;
  let chatPollId = null;
  let chatObserved = false;
  let lastQualityAttempt = 0;
  /** Инкремент при каждом переключении lowQuality — отменяет «устаревшие» таймеры качества. */
  let qualityUIEpoch = 0;
  /** Предыдущее состояние для диффа в syncFromStorage. */
  let prevSettings = null;

  // =====================================================================
  // Видимость DOM (Twitch оставляет скрытые клоны меню)
  // =====================================================================

  /** Элемент реально показан пользователю (не учитываем вынос за viewport). */
  function isQualityOptionElementVisible(el) {
    if (!(el instanceof Element)) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const st = window.getComputedStyle(el);
    if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) return false;
    return true;
  }

  /**
   * Опции качества в меню. Сначала только реально видимые (без скрытых клонов DOM);
   * если Twitch отдаёт нулевой rect при открытом меню — fallback без проверки размеров.
   */
  function listVisibleQualityWrappers() {
    const all = document.querySelectorAll(
      '[data-a-target="player-settings-submenu-quality-option"]'
    );
    const strict = [...all].filter(isQualityOptionElementVisible);
    if (strict.length > 0) return strict;
    return [...all].filter((el) => {
      if (!(el instanceof Element)) return false;
      const st = window.getComputedStyle(el);
      if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) return false;
      return true;
    });
  }

  /**
   * Элемент <video> (для гейта «есть ли трансляция»). Ищем в light DOM и во всех shadow
   * под деревом body — плеер Twitch часто не совпадает с [data-a-target="video-player"].
   */
  function findPlayerVideo() {
    const first = document.querySelector('video');
    if (first) return first;
    function walkShadows(root, depth) {
      if (!root || depth > 14) return null;
      if (typeof root.querySelector === 'function') {
        const v = root.querySelector('video');
        if (v) return v;
      }
      const nodes = root.querySelectorAll ? root.querySelectorAll('*') : [];
      for (const n of nodes) {
        if (n.shadowRoot) {
          const f = walkShadows(n.shadowRoot, depth + 1);
          if (f) return f;
        }
      }
      return null;
    }
    return walkShadows(document.body || document.documentElement, 0);
  }

  // =====================================================================
  // Связь с service worker: звук вкладки и строки журнала
  // =====================================================================

  function sendMuted(muted) {
    try {
      chrome.runtime.sendMessage({ type: 'SET_TAB_MUTED', muted });
    } catch (_) {
      /* контекст расширения недоступен */
    }
  }

  /** Пишет строку в activityLog, если в about включён сбор логов. */
  function logLine(line) {
    try {
      chrome.runtime.sendMessage({ type: 'LOG_ACTIVITY', line });
    } catch (_) {}
  }

  function tabTitle() {
    return document.title || '(без названия)';
  }

  // =====================================================================
  // Автосбор канальных бонусов
  // =====================================================================

  /**
   * Не путать с кнопкой «Баланс Bits и баллов» — у неё другой aria-label и внутри
   * data-test-selector bits/copo balance; клик открывает центр наград, не сбор бонуса.
   */
  function isPointsBalanceOrRewardsOpener(el) {
    if (!(el instanceof Element)) return true;
    const b = el.closest('button') || (el.tagName === 'BUTTON' ? el : null);
    if (!b) return true;
    if (b.querySelector('[data-test-selector="bits-balance-string"], [data-test-selector="copo-balance-string"]')) {
      return true;
    }
    const label = (b.getAttribute('aria-label') || '').trim().toLowerCase();
    if (label.includes('баланс') && (label.includes('bits') || label.includes('баллов'))) return true;
    if (label.includes('balance') && label.includes('bits')) return true;
    const t = (b.getAttribute('data-a-target') || '').toLowerCase();
    if (t.includes('balance') && !t.includes('claim-channel-points-bonus')) return true;
    if (t.includes('reward-center') || t.includes('channel-points-balance')) return true;
    return false;
  }

  function findBonusButton() {
    const exactTarget = document.querySelector('[data-a-target="claim-channel-points-bonus"]');
    if (exactTarget && !isPointsBalanceOrRewardsOpener(exactTarget)) return exactTarget;

    const exactLabels = [
      'Получить бонус',
      'Claim Bonus',
      'Get Bonus',
      'Bonus erhalten',
      'Reclamar bonificación'
    ];
    for (const label of exactLabels) {
      const el = document.querySelector(`button[aria-label="${label}"], [role="button"][aria-label="${label}"]`);
      if (el && !isPointsBalanceOrRewardsOpener(el)) return el;
    }

    const looseSelectors = [
      'button[aria-label*="Получить бонус"]',
      'button[aria-label*="Claim Bonus"]',
      'button[aria-label*="Get Bonus"]',
      'button[data-a-target*="claim-channel-points-bonus"]',
      '[role="button"][aria-label*="Получить бонус"]'
    ];
    for (const sel of looseSelectors) {
      const nodes = document.querySelectorAll(sel);
      for (const node of nodes) {
        if (!isPointsBalanceOrRewardsOpener(node)) return node;
      }
    }
    return null;
  }

  function clickBonusButton() {
    const btn = findBonusButton();
    if (!btn) return false;
    btn.click();
    logLine(`Бонус получен во вкладке ${tabTitle()}`);
    return true;
  }

  function disconnectChatObserver() {
    if (chatObserver) {
      chatObserver.disconnect();
      chatObserver = null;
    }
    chatObserved = false;
  }

  function attachChatObserver() {
    const chatArea = document.querySelector('.chat-input__buttons-container');
    if (!chatArea) return false;
    if (chatObserved && chatObserver) return true;

    disconnectChatObserver();
    chatObserver = new MutationObserver(() => clickBonusButton());
    chatObserver.observe(chatArea, { childList: true, subtree: true });
    chatObserved = true;
    clickBonusButton();
    return true;
  }

  function stopChatPoll() {
    if (chatPollId != null) {
      window.clearInterval(chatPollId);
      chatPollId = null;
    }
  }

  /** Пока нет чата на SPA — опрос до CHAT_POLL_MAX попыток. */
  function startChatPoll() {
    if (chatPollId != null) return;
    let n = 0;
    chatPollId = window.setInterval(() => {
      if (attachChatObserver()) {
        stopChatPoll();
        return;
      }
      n += 1;
      if (n >= CHAT_POLL_MAX) stopChatPoll();
    }, CHAT_POLL_MS);
  }

  function clearBonusInterval() {
    if (periodicId != null) {
      clearInterval(periodicId);
      periodicId = null;
    }
  }

  function stopBonusCollection() {
    disconnectChatObserver();
    clearBonusInterval();
    stopChatPoll();
  }

  function startBonusCollection() {
    startChatPoll();
    attachChatObserver();
    clearBonusInterval();
    clickBonusButton();
    periodicId = window.setInterval(() => clickBonusButton(), PERIODIC_MS);
  }

  // =====================================================================
  // Плеер: шестерёнка и навигация по слоям меню (главный список → список разрешений)
  // =====================================================================

  function openPlayerSettings() {
    const btn =
      document.querySelector('button[data-a-target="player-settings-button"]') ||
      document.querySelector('[data-a-target="player-settings-button"]');
    if (!btn) return false;
    btn.click();
    return true;
  }

  function normalizeUiText(el) {
    return (el && el.textContent ? el.textContent : '').replace(/\s+/g, ' ').trim();
  }

  /**
   * Элемент для перехода к подменю качества: актуальный data-a-target, затем эвристики по тексту.
   */
  function findQualityEntry() {
    const mainQuality = document.querySelector('[data-a-target="player-settings-menu-item-quality"]');
    if (mainQuality && isQualityOptionElementVisible(mainQuality)) return mainQuality;

    const legacyToggle =
      document.querySelector('[data-a-target="player-settings-submenu-toggle-quality"]') ||
      document.querySelector(
        '[data-a-target^="player-settings-submenu-toggle-"][data-a-target*="quality"]'
      );
    if (legacyToggle && isQualityOptionElementVisible(legacyToggle)) return legacyToggle;

    const candidates = document.querySelectorAll(
      '[role="menuitem"], [role="menuitemradio"], button, [role="button"]'
    );
    for (const el of candidates) {
      const t = normalizeUiText(el);
      if (!t || t.length > 96) continue;
      if (!isQualityOptionElementVisible(el)) continue;
      if (/качество\s+видео/i.test(t)) return el;
      if (/^video\s*quality$/i.test(t)) return el;
      if (/^качество$/i.test(t) || /^quality$/i.test(t) || /^qualité$/i.test(t)) return el;
      if (/quality/i.test(t) && /video/i.test(t) && t.length < 48) return el;
      if (/качество/i.test(t) && t.length < 36 && !/\d+\s*p/i.test(t)) return el;
    }
    return null;
  }

  function isQualityResolutionListVisible() {
    return listVisibleQualityWrappers().length > 0;
  }

  /** Видна строка «Качество» в главном меню (ещё не список 160p/720p). */
  function isMainQualityMenuItemVisible() {
    const el = document.querySelector('[data-a-target="player-settings-menu-item-quality"]');
    return !!(el && isQualityOptionElementVisible(el));
  }

  /**
   * Один шаг к списку разрешений:
   * - уже в списке → ничего;
   * - иначе клик по пункту «Качество»;
   * - иначе «Назад» из вложенного экрана (Дополнительно и т.д.).
   */
  function attemptOpenQualitySubmenuStep() {
    if (isQualityResolutionListVisible()) return;
    const entry = findQualityEntry();
    if (entry) {
      entry.click();
      return;
    }
    const back = document.querySelector('button[data-test-selector="main-menu"]');
    if (back && isQualityOptionElementVisible(back)) back.click();
  }

  /**
   * Ждёт появления видимых radio-опций качества; периодически повторяет attemptOpenQualitySubmenuStep.
   */
  function waitForQualityMenu(maxMs, onDone) {
    const t0 = Date.now();
    let lastRecover = 0;
    const tick = () => {
      if (isQualityResolutionListVisible()) {
        onDone(true);
        return;
      }
      const now = Date.now();
      if (now - t0 >= maxMs) {
        onDone(false);
        return;
      }
      if (now - lastRecover >= QUALITY_RECOVER_STEP_MS) {
        lastRecover = now;
        attemptOpenQualitySubmenuStep();
      }
      window.setTimeout(tick, QUALITY_POLL_MS);
    };
    tick();
  }

  function openQualitySubmenuIfNeeded() {
    if (isQualityResolutionListVisible()) return;
    attemptOpenQualitySubmenuStep();
    if (!isQualityResolutionListVisible() && !isMainQualityMenuItemVisible()) {
      const legacy = document.querySelector('[data-a-target="player-settings-submenu-toggle-quality"]');
      if (legacy && isQualityOptionElementVisible(legacy)) legacy.click();
    }
  }

  function closePlayerMenus() {
    for (let i = 0; i < 2; i++) {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      );
    }
  }

  // =====================================================================
  // Парсинг и выбор качества (React radio)
  // =====================================================================

  function parseResolutionScore(text) {
    const m = text.match(/(\d+)\s*p(?:\d+)?/i);
    return m ? parseInt(m[1], 10) : null;
  }

  /** Текст опции похож на «Авто» / automatic, без числа вроде 720p. */
  function textLooksLikeAutoQuality(text) {
    const flat = (text || '').replace(/\s+/g, ' ').trim();
    if (!flat || parseResolutionScore(flat) != null) return false;
    return (
      /автоматически/i.test(flat) ||
      /^авто$/i.test(flat) ||
      /^авто\s/i.test(flat) ||
      /^auto\b/i.test(flat) ||
      /^automatic$/i.test(flat) ||
      /^automático\b/i.test(flat) ||
      /auto\s*\(/i.test(flat)
    );
  }

  /** Выбранная видимая опция (по checked у radio внутри обёртки). */
  function getCheckedQualityWrapper() {
    for (const wrap of listVisibleQualityWrappers()) {
      const input = wrap.querySelector('input[type="radio"]');
      if (input && input.checked) return wrap;
    }
    return null;
  }

  /** Все видимые фиксированные разрешения с числом пикселей; lowest — минимальный score. */
  function collectResolutionOptions() {
    const wrappers = listVisibleQualityWrappers();
    const options = [];
    for (const w of wrappers) {
      const flat = normalizeUiText(w);
      if (textLooksLikeAutoQuality(flat)) continue;
      const score = parseResolutionScore(flat);
      if (score == null) continue;
      const shortLabel = flat.match(/\d+\s*p(?:\d+)?/i)?.[0] || flat.slice(0, 28);
      options.push({ wrapper: w, score, label: shortLabel });
    }
    if (!options.length) return { lowest: null, minScore: null };
    const minScore = Math.min(...options.map((o) => o.score));
    const lows = options.filter((o) => o.score === minScore);
    return { lowest: lows[lows.length - 1], minScore };
  }

  function getSelectedQualityScore() {
    const w = getCheckedQualityWrapper();
    if (!w) return null;
    const flat = normalizeUiText(w);
    if (textLooksLikeAutoQuality(flat)) return null;
    return parseResolutionScore(flat);
  }

  /** Обёртка пункта «Автоматически» / первая без числового разрешения. */
  function findAutoQualityWrapper() {
    const wrappers = listVisibleQualityWrappers();
    if (!wrappers.length) return null;
    for (const w of wrappers) {
      if (textLooksLikeAutoQuality(normalizeUiText(w))) return w;
    }
    for (const w of wrappers) {
      if (!parseResolutionScore(normalizeUiText(w))) return w;
    }
    return wrappers[0];
  }

  /** Для обхода пассивных обработчиков React: pointer → mouse → click. */
  function syntheticClick(he) {
    try {
      he.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, cancelable: true, view: window })
      );
      he.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
      he.dispatchEvent(
        new PointerEvent('pointerup', { bubbles: true, cancelable: true, view: window })
      );
      he.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
      he.click();
    } catch (_) {
      try {
        he.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      } catch (_2) {}
    }
  }

  /** Снятие controlled-атрибута checked у React: дескриптор прототипа + события. */
  function setNativeRadioChecked(input) {
    if (!input || input.type !== 'radio') return;
    try {
      const desc = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'checked');
      if (desc && desc.set) desc.set.call(input, true);
      else input.checked = true;
    } catch (_) {
      input.checked = true;
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  /** Выбор конкретного разрешения (минимальное). */
  function activateQualityWrapper(wrapper) {
    if (!wrapper) return;
    const row = wrapper.closest('[role="menuitemradio"]');
    const label = wrapper.querySelector('label.tw-radio__label, label[for], label');
    const input = wrapper.querySelector('input[type="radio"]');
    const chain = /** @type {HTMLElement[]} */ ([row, label, input].filter((n) => n != null));
    for (const he of chain) syntheticClick(he);
    if (input) setNativeRadioChecked(input);
  }

  /** Режим «Авто»: акцент на label + двойная попытка. */
  function applyAutoQualitySelection(wrapper) {
    if (!wrapper) return;
    const applyOnce = () => {
      const label = wrapper.querySelector('label.tw-radio__label, label[for], label');
      const input = wrapper.querySelector('input[type="radio"]');
      const row = wrapper.closest('[role="menuitemradio"]');

      if (label) {
        try {
          label.focus();
        } catch (_) {}
        syntheticClick(label);
      }
      if (input) {
        setNativeRadioChecked(input);
        input.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        setNativeRadioChecked(input);
      }
      if (row) {
        row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      }
    };
    applyOnce();
    window.setTimeout(applyOnce, 100);
  }

  // =====================================================================
  // Сценарии качества (вызов из sync / таймера)
  // =====================================================================

  /** При выключении lowQuality: один раз выставить «Авто», затем закрыть меню. */
  function trySetAutoQualityOnce() {
    if (!findPlayerVideo()) return;

    const myEpoch = qualityUIEpoch;
    closePlayerMenus();
    window.setTimeout(() => {
      if (myEpoch !== qualityUIEpoch || settings.quality) return;
      if (!openPlayerSettings()) return;

      window.setTimeout(() => {
        if (myEpoch !== qualityUIEpoch || settings.quality) return;
        openQualitySubmenuIfNeeded();

        waitForQualityMenu(QUALITY_WAIT_LIST_MS_LONG, (menuOk) => {
          if (myEpoch !== qualityUIEpoch || settings.quality) return;
          if (!menuOk) {
            closePlayerMenus();
            return;
          }
          const cur = getCheckedQualityWrapper();
          if (cur && textLooksLikeAutoQuality(normalizeUiText(cur))) {
            closePlayerMenus();
            return;
          }
          const wrap = findAutoQualityWrapper();
          if (!wrap) {
            closePlayerMenus();
            return;
          }
          const logLabel = normalizeUiText(wrap).slice(0, 40) || 'Автоматически';
          applyAutoQualitySelection(wrap);
          logLine(`Изменено качество видео во вкладке ${tabTitle()} на ${logLabel}`);
          window.setTimeout(() => {
            if (myEpoch === qualityUIEpoch && !settings.quality) closePlayerMenus();
          }, 400);
        });
      }, QUALITY_AFTER_LOAD_MS);
    }, 150);
  }

  /** При включённом lowQuality: применить минимум, если ещё не выбран. */
  function trySetLowestQuality() {
    if (!settings.quality) return;
    const now = Date.now();
    if (now - lastQualityAttempt < QUALITY_THROTTLE_MS) return;
    lastQualityAttempt = now;
    const myEpoch = qualityUIEpoch;

    if (!findPlayerVideo()) return;
    if (!openPlayerSettings()) return;

    window.setTimeout(() => {
      if (myEpoch !== qualityUIEpoch || !settings.quality) {
        closePlayerMenus();
        return;
      }
      openQualitySubmenuIfNeeded();

      waitForQualityMenu(QUALITY_WAIT_LIST_MS, (menuOk) => {
        if (myEpoch !== qualityUIEpoch || !settings.quality) {
          closePlayerMenus();
          return;
        }
        if (!menuOk) {
          closePlayerMenus();
          return;
        }
        const { lowest, minScore } = collectResolutionOptions();
        if (!lowest || minScore == null) {
          closePlayerMenus();
          return;
        }
        const selectedScore = getSelectedQualityScore();
        if (selectedScore != null && selectedScore <= minScore) {
          closePlayerMenus();
          return;
        }
        const checkedW = getCheckedQualityWrapper();
        if (checkedW && checkedW === lowest.wrapper) {
          closePlayerMenus();
          return;
        }
        activateQualityWrapper(lowest.wrapper);
        logLine(`Изменено качество видео во вкладке ${tabTitle()} на ${lowest.label || 'неизвестно'}`);
        window.setTimeout(() => closePlayerMenus(), 350);
      });
    }, QUALITY_OPEN_SETTINGS_MS);
  }

  /**
   * Синхронизация с chrome.storage.local.
   * При смене lowQuality инкрементируется qualityUIEpoch — асинхронные колбэки качества отваливаются по myEpoch.
   */
  function syncFromStorage(r) {
    const next = {
      auto: !!r[KEY_AUTO],
      mute: !!r[KEY_TAB_MUTE],
      quality: !!r[KEY_LOW_QUALITY]
    };
    settings = next;

    if (prevSettings) {
      if (next.mute !== prevSettings.mute) sendMuted(next.mute);
      if (next.auto !== prevSettings.auto) {
        if (next.auto) startBonusCollection();
        else stopBonusCollection();
      }
      if (next.quality !== prevSettings.quality) {
        qualityUIEpoch++;
        if (next.quality) {
          trySetLowestQuality();
        } else if (prevSettings.quality) {
          trySetAutoQualityOnce();
        }
      }
    } else {
      sendMuted(next.mute);
      if (next.auto) startBonusCollection();
      if (next.quality) trySetLowestQuality();
    }

    prevSettings = next;
  }

  function refreshFromStorage() {
    chrome.storage.local.get(STORAGE_KEYS, (r) => {
      if (chrome.runtime.lastError) return;
      syncFromStorage(r);
    });
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (!changes[KEY_AUTO] && !changes[KEY_TAB_MUTE] && !changes[KEY_LOW_QUALITY]) return;
    chrome.storage.local.get(STORAGE_KEYS, (r) => {
      if (chrome.runtime.lastError) return;
      syncFromStorage(r);
    });
  });

  refreshFromStorage();
})();
