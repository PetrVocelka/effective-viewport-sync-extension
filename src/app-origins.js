// Single source of truth for the origins allowed to drive this extension.
// Mirrored in manifest.json (content_scripts[app-bridge].matches); keep both in sync.
// The service worker is the authority: app-bridge.js only repeats this check as defense in depth.
export const PRODUCTION_APP_ORIGIN = 'https://effectiveviewport.com';
export const LOCAL_APP_HOSTNAMES = ['localhost', '127.0.0.1'];

export function isAllowedAppOrigin(origin) {
  if (typeof origin !== 'string') {
    return false;
  }

  let url;

  try {
    url = new URL(origin);
  } catch {
    return false;
  }

  // Require a bare origin (no path, credentials, query or hash), not just any URL.
  if (url.origin !== origin || origin === 'null') {
    return false;
  }

  if (origin === PRODUCTION_APP_ORIGIN) {
    return true;
  }

  return url.protocol === 'http:' && LOCAL_APP_HOSTNAMES.includes(url.hostname);
}
