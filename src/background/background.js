'use strict';

/**
 * Service worker: приём сообщений от content script.
 *
 * - SET_TAB_MUTED — включает/выключает mute вкладки-отправителя (tabs.update).
 * - LOG_ACTIVITY — дописывает строку в activityLog, если пользователь включил сбор в about.
 *
 * Ключи storage для лога совпадают с about.js.
 */
const LOG_MAX_ENTRIES = 500;

const STORAGE = {
  logEnabled: 'logCollectionEnabled',
  activityLog: 'activityLog'
};

/** Добавляет строку с меткой времени; обрезает хвост по LOG_MAX_ENTRIES. */
async function appendActivityLog(line) {
  const data = await chrome.storage.local.get([STORAGE.logEnabled, STORAGE.activityLog]);
  if (!data[STORAGE.logEnabled]) return;

  const prev = data[STORAGE.activityLog];
  const arr = Array.isArray(prev) ? prev : [];
  const stamp = new Date().toLocaleString('ru-RU');
  arr.push(`[${stamp}] ${line}`);
  while (arr.length > LOG_MAX_ENTRIES) arr.shift();
  await chrome.storage.local.set({ [STORAGE.activityLog]: arr });
}

/**
 * ID вкладки для mute: обычно sender.tab.id; если нет — ищем по sender.url среди вкладок Twitch.
 * Без host_permissions для twitch.tv query/update могут не сработать.
 */
async function resolveTabIdForMute(sender) {
  if (sender.tab?.id != null) return sender.tab.id;
  const frameUrl = sender.url;
  if (!frameUrl || !/twitch\.tv/i.test(frameUrl)) return null;
  try {
    const norm = (u) => (u || '').split('#')[0];
    const target = norm(frameUrl);
    const candidates = await chrome.tabs.query({ url: '*://*.twitch.tv/*' });
    const exact = candidates.find((t) => t.url && norm(t.url) === target);
    if (exact?.id != null) return exact.id;
    const active = candidates.find((t) => t.active);
    return active?.id ?? candidates[0]?.id ?? null;
  } catch (_) {
    return null;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // async sendResponse — возвращаем true, чтобы порт не закрылся до колбэка.
  if (msg?.type === 'SET_TAB_MUTED') {
    void (async () => {
      const tabId = await resolveTabIdForMute(sender);
      if (tabId == null) {
        sendResponse({ ok: false, error: 'no_tab' });
        return;
      }
      chrome.tabs.update(tabId, { muted: !!msg.muted }, async () => {
        if (chrome.runtime.lastError) {
          sendResponse({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        if (msg.muted) {
          try {
            const t = await chrome.tabs.get(tabId);
            await appendActivityLog(`Выключен звук во вкладке ${t.title || '(без названия)'}`);
          } catch (_) {
            await appendActivityLog('Выключен звук во вкладке (заголовок недоступен)');
          }
        }
        sendResponse({ ok: true });
      });
    })();
    return true;
  }

  if (msg?.type === 'LOG_ACTIVITY' && typeof msg.line === 'string') {
    appendActivityLog(msg.line)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
});
