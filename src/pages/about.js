'use strict';

/**
 * Страница «О расширении»: переключатель записи лога, текстовое поле журнала, очистка.
 * Лог пишет background при LOG_ACTIVITY и при mute; content шлёт только текст события.
 */
const KEY_LOG_FLAG = 'logCollectionEnabled';
const KEY_LOG_DATA = 'activityLog';

/** Обновляет textarea; при непустом логе — прокрутка вниз. */
function renderLog(arr) {
  const ta = document.getElementById('logView');
  if (!ta) return;
  if (!Array.isArray(arr) || arr.length === 0) {
    ta.value = '';
    return;
  }
  ta.value = arr.join('\n');
  ta.scrollTop = ta.scrollHeight;
}

document.addEventListener('DOMContentLoaded', () => {
  const cb = document.getElementById('logCollectionEnabled');
  const clearBtn = document.getElementById('clearLog');

  chrome.storage.local.get([KEY_LOG_FLAG, KEY_LOG_DATA], (r) => {
    if (cb) cb.checked = !!r[KEY_LOG_FLAG];
    renderLog(r[KEY_LOG_DATA]);
  });

  if (cb) {
    cb.addEventListener('change', () => {
      chrome.storage.local.set({ [KEY_LOG_FLAG]: cb.checked });
    });
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[KEY_LOG_DATA]) {
      renderLog(changes[KEY_LOG_DATA].newValue);
    }
    if (changes[KEY_LOG_FLAG] && cb) {
      cb.checked = !!changes[KEY_LOG_FLAG].newValue;
    }
  });

  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      chrome.storage.local.set({ [KEY_LOG_DATA]: [] }, () => renderLog([]));
    });
  }
});
