'use strict';

/**
 * Popup: три чекбокса → chrome.storage.local.
 * Имена ключей должны совпадать с content.js (STORAGE_KEYS).
 */
const KEY_AUTO = 'autoCollectEnabled';
const KEY_TAB_MUTE = 'tabMuteEnabled';
const KEY_LOW_QUALITY = 'lowQualityEnabled';

const ABOUT_PAGE = 'src/pages/about.html';

document.addEventListener('DOMContentLoaded', () => {
  const autoCb = document.getElementById('autoCollect');
  const muteCb = document.getElementById('tabMute');
  const qualityCb = document.getElementById('lowQuality');
  const aboutBtn = document.getElementById('openAbout');

  const keys = [KEY_AUTO, KEY_TAB_MUTE, KEY_LOW_QUALITY];

  chrome.storage.local.get(keys, (r) => {
    autoCb.checked = !!r[KEY_AUTO];
    muteCb.checked = !!r[KEY_TAB_MUTE];
    qualityCb.checked = !!r[KEY_LOW_QUALITY];
  });

  autoCb.addEventListener('change', () => {
    chrome.storage.local.set({ [KEY_AUTO]: autoCb.checked });
  });
  muteCb.addEventListener('change', () => {
    chrome.storage.local.set({ [KEY_TAB_MUTE]: muteCb.checked });
  });
  qualityCb.addEventListener('change', () => {
    chrome.storage.local.set({ [KEY_LOW_QUALITY]: qualityCb.checked });
  });

  aboutBtn.addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL(ABOUT_PAGE) });
  });
});
