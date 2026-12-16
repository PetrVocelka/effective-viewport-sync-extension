/* global chrome */

import { PRODUCTION_APP_ORIGIN, isAllowedAppOrigin } from './app-origins.js';

const DEFAULT_APP_ORIGIN = PRODUCTION_APP_ORIGIN;

const action = document.querySelector('#open-effective-viewport');
const status = document.querySelector('#popup-status');

action?.addEventListener('click', async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const tabUrl = tab?.url;

    if (!tabUrl || !isSupportedTabUrl(tabUrl)) {
      setStatus('Open a regular http(s) page first, then try again.', true);
      return;
    }

    await chrome.tabs.create({
      url: await createEffectiveViewportUrl(tabUrl),
    });

    window.close();
  } catch {
    setStatus('Could not read the active tab URL. Try reloading the extension.', true);
  }
});

async function getAppOrigin() {
  const { effectiveViewportAppOrigin } = await chrome.storage.local.get(
    'effectiveViewportAppOrigin',
  );

  if (typeof effectiveViewportAppOrigin !== 'string') {
    return DEFAULT_APP_ORIGIN;
  }

  return isAllowedAppOrigin(effectiveViewportAppOrigin)
    ? effectiveViewportAppOrigin
    : DEFAULT_APP_ORIGIN;
}

async function createEffectiveViewportUrl(tabUrl) {
  const appUrl = new URL(await getAppOrigin());
  appUrl.pathname = '/board/';
  appUrl.search = '';
  // Pass the URL in the fragment so it stays client-side and never appears in HTTP requests or server logs.
  appUrl.hash = `url=${encodeURIComponent(tabUrl)}`;
  return appUrl.toString();
}

function isSupportedTabUrl(tabUrl) {
  try {
    const url = new URL(tabUrl);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function setStatus(message, isError) {
  if (!status) {
    return;
  }

  status.textContent = message;
  status.classList.toggle('popup__hint--error', isError);
}
