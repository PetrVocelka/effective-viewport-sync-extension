/* global chrome */

(() => {
  const cleanupKey = '__effectiveViewportAppBridgeCleanup';

  if (typeof globalThis[cleanupKey] === 'function') {
    try {
      globalThis[cleanupKey]();
    } catch {
      // A prior extension context can be invalidated after reload.
    }
  }

  const appSyncStateMessage = 'effective-viewport:sync-state:v2';
  const appAuditResultMessage = 'effective-viewport:audit-result';
  const appExtensionReadyMessage = 'effective-viewport:extension-ready';
  const appAllowBlockedIframesMessage = 'effective-viewport:allow-blocked-iframes';
  const appAllowBlockedIframesResultMessage = 'effective-viewport:allow-blocked-iframes-result';
  const appProbePreviewUrlMessage = 'effective-viewport:probe-preview-url';
  const appProbePreviewUrlResultMessage = 'effective-viewport:probe-preview-url-result';
  const appCaptureVisibleTabMessage = 'effective-viewport:capture-visible-tab';
  const appCaptureVisibleTabResultMessage = 'effective-viewport:capture-visible-tab-result';
  const appDownloadCaptureMessage = 'effective-viewport:download-capture';
  const appDownloadCaptureResultMessage = 'effective-viewport:download-capture-result';
  const appTrackedNavigationMessage = 'effective-viewport:tracked-navigation';
  const extensionStatusMessage = 'effective-viewport:extension-status';
  const runtimeAppSyncStateMessage = 'EV_APP_SYNC_STATE';
  const runtimeAuditResultMessage = 'EV_AUDIT_RESULT';
  const runtimeAllowBlockedIframesMessage = 'EV_ALLOW_BLOCKED_IFRAMES';
  const runtimeProbePreviewUrlMessage = 'EV_PROBE_PREVIEW_URL';
  const runtimeCaptureVisibleTabMessage = 'EV_CAPTURE_VISIBLE_TAB';
  const runtimeDownloadCaptureMessage = 'EV_DOWNLOAD_CAPTURE';
  const runtimeTrackedNavigationMessage = 'EV_TRACKED_NAVIGATION';
  const extensionRootSelector =
    '[data-effective-viewport-canvas="true"], [data-effective-viewport-extension-root="true"]';

  const handleRuntimeMessage = (message) => {
    if (!document.querySelector(extensionRootSelector)) {
      return;
    }

    if (isRuntimeAuditResult(message)) {
      window.postMessage(
        {
          type: appAuditResultMessage,
          sessionId: message.payload.sessionId,
          frameId: message.payload.frameId,
          check: message.payload.check,
          status: message.payload.status,
          overflowPx: message.payload.overflowPx,
          scrollbarSuppressedOverflowPx: message.payload.scrollbarSuppressedOverflowPx,
          scrollbarWidth: message.payload.scrollbarWidth,
          auditRequestId: message.payload.auditRequestId,
        },
        window.location.origin,
      );
      return;
    }

    if (isRuntimeTrackedNavigation(message)) {
      window.postMessage(
        {
          type: appTrackedNavigationMessage,
          sessionId: message.payload.sessionId,
          frameId: message.payload.frameId,
          url: message.payload.url,
          navigatedFrameIds: Array.isArray(message.payload.navigatedFrameIds)
            ? message.payload.navigatedFrameIds
            : [message.payload.frameId],
        },
        window.location.origin,
      );
    }
  };

  const handleWindowMessage = (event) => {
    if (window.top !== window || event.source !== window) {
      return;
    }

    if (!document.querySelector(extensionRootSelector)) {
      return;
    }

    if (isAppAllowBlockedIframesRequest(event.data)) {
      sendAllowBlockedIframesRequest(event.data);
      return;
    }

    if (isAppProbePreviewUrlRequest(event.data)) {
      sendProbePreviewUrlRequest(event.data);
      return;
    }

    if (isAppCaptureVisibleTabRequest(event.data)) {
      sendCaptureVisibleTabRequest(event.data);
      return;
    }

    if (isAppDownloadCaptureRequest(event.data)) {
      sendDownloadCaptureRequest(event.data);
      return;
    }

    if (!isAppSyncState(event.data)) {
      return;
    }

    sendRuntimeMessage(
      {
        type: runtimeAppSyncStateMessage,
        payload: {
          sessionId: event.data.sessionId,
          testUrl: event.data.testUrl,
          trackedFrameId: event.data.trackedFrameId,
          clickSyncEnabled: event.data.clickSyncEnabled,
          scrollSyncEnabled: event.data.scrollSyncEnabled,
          keySyncEnabled: event.data.keySyncEnabled,
          auditEnabled: event.data.auditEnabled,
          auditRequestId: event.data.auditRequestId,
          frameIds: event.data.frameIds,
        },
      },
      event.data.sessionId,
    );
  };

  chrome.runtime.onMessage.addListener(handleRuntimeMessage);
  window.addEventListener('message', handleWindowMessage);
  window.postMessage(
    {
      type: appExtensionReadyMessage,
    },
    window.location.origin,
  );

  globalThis[cleanupKey] = () => {
    window.removeEventListener('message', handleWindowMessage);
    try {
      chrome.runtime.onMessage.removeListener(handleRuntimeMessage);
    } catch {
      // The old extension context can already be invalidated during reload.
    }
  };

  function sendRuntimeMessage(message, sessionId) {
    try {
      chrome.runtime
        .sendMessage(message)
        .then(() => postExtensionStatus(sessionId, true))
        .catch(() => postExtensionStatus(sessionId, false));
    } catch {
      postExtensionStatus(sessionId, false);
      window.removeEventListener('message', handleWindowMessage);
    }
  }

  function postExtensionStatus(sessionId, isConnected) {
    window.postMessage(
      {
        type: extensionStatusMessage,
        sessionId,
        isConnected,
      },
      window.location.origin,
    );
  }

  function sendAllowBlockedIframesRequest(request) {
    const fallbackError = 'Could not allow blocked iframes. Try reloading the Sync extension.';

    try {
      chrome.runtime
        .sendMessage({
          type: runtimeAllowBlockedIframesMessage,
          payload: {
            sessionId: request.sessionId,
            requestId: request.requestId,
            url: request.url,
            domains: Array.isArray(request.domains) ? request.domains : undefined,
            remember: Boolean(request.remember),
          },
        })
        .then((response) => {
          window.postMessage(
            {
              type: appAllowBlockedIframesResultMessage,
              sessionId: request.sessionId,
              requestId: request.requestId,
              ok: Boolean(response?.ok),
              domains: Array.isArray(response?.domains) ? response.domains : undefined,
              error: typeof response?.error === 'string' ? response.error : undefined,
            },
            window.location.origin,
          );
          postExtensionStatus(request.sessionId, true);
        })
        .catch(() => {
          postAllowBlockedIframesError(request, fallbackError);
          postExtensionStatus(request.sessionId, false);
        });
    } catch {
      postAllowBlockedIframesError(request, fallbackError);
      postExtensionStatus(request.sessionId, false);
    }
  }

  function sendProbePreviewUrlRequest(request) {
    const fallbackError = 'Could not inspect this URL via the Sync extension.';

    try {
      chrome.runtime
        .sendMessage({
          type: runtimeProbePreviewUrlMessage,
          payload: {
            sessionId: request.sessionId,
            requestId: request.requestId,
            url: request.url,
            embedderOrigin: window.location.origin,
          },
        })
        .then((response) => {
          window.postMessage(
            {
              type: appProbePreviewUrlResultMessage,
              sessionId: request.sessionId,
              requestId: request.requestId,
              ok: Boolean(response?.ok),
              result: response?.result,
              error: typeof response?.error === 'string' ? response.error : undefined,
            },
            window.location.origin,
          );
          postExtensionStatus(request.sessionId, true);
        })
        .catch(() => {
          postProbePreviewUrlError(request, fallbackError);
          postExtensionStatus(request.sessionId, false);
        });
    } catch {
      postProbePreviewUrlError(request, fallbackError);
      postExtensionStatus(request.sessionId, false);
    }
  }

  function postProbePreviewUrlError(request, error) {
    window.postMessage(
      {
        type: appProbePreviewUrlResultMessage,
        sessionId: request.sessionId,
        requestId: request.requestId,
        ok: false,
        error,
      },
      window.location.origin,
    );
  }

  function postAllowBlockedIframesError(request, error) {
    window.postMessage(
      {
        type: appAllowBlockedIframesResultMessage,
        sessionId: request.sessionId,
        requestId: request.requestId,
        ok: false,
        error,
      },
      window.location.origin,
    );
  }

  function sendCaptureVisibleTabRequest(request) {
    const fallbackError = 'Could not capture the visible tab. Try reloading the Sync extension.';

    try {
      chrome.runtime
        .sendMessage({
          type: runtimeCaptureVisibleTabMessage,
          payload: {
            sessionId: request.sessionId,
            requestId: request.requestId,
          },
        })
        .then((response) => {
          window.postMessage(
            {
              type: appCaptureVisibleTabResultMessage,
              sessionId: request.sessionId,
              requestId: request.requestId,
              ok: Boolean(response?.ok),
              dataUrl: typeof response?.dataUrl === 'string' ? response.dataUrl : undefined,
              error: typeof response?.error === 'string' ? response.error : undefined,
            },
            window.location.origin,
          );
          postExtensionStatus(request.sessionId, true);
        })
        .catch(() => {
          postCaptureVisibleTabError(request, fallbackError);
          postExtensionStatus(request.sessionId, false);
        });
    } catch {
      postCaptureVisibleTabError(request, fallbackError);
      postExtensionStatus(request.sessionId, false);
    }
  }

  function postCaptureVisibleTabError(request, error) {
    window.postMessage(
      {
        type: appCaptureVisibleTabResultMessage,
        sessionId: request.sessionId,
        requestId: request.requestId,
        ok: false,
        error,
      },
      window.location.origin,
    );
  }

  function sendDownloadCaptureRequest(request) {
    const fallbackError = 'Could not download the screenshot. Try reloading the Sync extension.';

    try {
      chrome.runtime
        .sendMessage({
          type: runtimeDownloadCaptureMessage,
          payload: {
            sessionId: request.sessionId,
            requestId: request.requestId,
            dataUrl: request.dataUrl,
            filename: request.filename,
          },
        })
        .then((response) => {
          window.postMessage(
            {
              type: appDownloadCaptureResultMessage,
              sessionId: request.sessionId,
              requestId: request.requestId,
              ok: Boolean(response?.ok),
              error: typeof response?.error === 'string' ? response.error : undefined,
            },
            window.location.origin,
          );
          postExtensionStatus(request.sessionId, true);
        })
        .catch(() => {
          postDownloadCaptureError(request, fallbackError);
          postExtensionStatus(request.sessionId, false);
        });
    } catch {
      postDownloadCaptureError(request, fallbackError);
      postExtensionStatus(request.sessionId, false);
    }
  }

  function postDownloadCaptureError(request, error) {
    window.postMessage(
      {
        type: appDownloadCaptureResultMessage,
        sessionId: request.sessionId,
        requestId: request.requestId,
        ok: false,
        error,
      },
      window.location.origin,
    );
  }

  function isAppSyncState(value) {
    if (!value || typeof value !== 'object') {
      return false;
    }

    return (
      value.type === appSyncStateMessage &&
      value.source === 'effective-viewport' &&
      typeof value.sessionId === 'string' &&
      (typeof value.testUrl === 'string' || value.testUrl === null) &&
      (typeof value.trackedFrameId === 'string' || value.trackedFrameId === null) &&
      typeof value.clickSyncEnabled === 'boolean' &&
      typeof value.scrollSyncEnabled === 'boolean' &&
      typeof value.keySyncEnabled === 'boolean' &&
      typeof value.auditEnabled === 'boolean' &&
      typeof value.auditRequestId === 'string' &&
      Array.isArray(value.frameIds)
    );
  }

  function isAppCaptureVisibleTabRequest(value) {
    return (
      value &&
      typeof value === 'object' &&
      value.type === appCaptureVisibleTabMessage &&
      value.source === 'effective-viewport' &&
      typeof value.sessionId === 'string' &&
      typeof value.requestId === 'string'
    );
  }

  function isAppAllowBlockedIframesRequest(value) {
    return (
      value &&
      typeof value === 'object' &&
      value.type === appAllowBlockedIframesMessage &&
      value.source === 'effective-viewport' &&
      typeof value.sessionId === 'string' &&
      typeof value.requestId === 'string' &&
      typeof value.url === 'string' &&
      (value.remember === undefined || typeof value.remember === 'boolean') &&
      (value.domains === undefined ||
        (Array.isArray(value.domains) &&
          value.domains.every((domain) => typeof domain === 'string')))
    );
  }

  function isAppProbePreviewUrlRequest(value) {
    return (
      value &&
      typeof value === 'object' &&
      value.type === appProbePreviewUrlMessage &&
      value.source === 'effective-viewport' &&
      typeof value.sessionId === 'string' &&
      typeof value.requestId === 'string' &&
      typeof value.url === 'string'
    );
  }

  function isAppDownloadCaptureRequest(value) {
    return (
      value &&
      typeof value === 'object' &&
      value.type === appDownloadCaptureMessage &&
      value.source === 'effective-viewport' &&
      typeof value.sessionId === 'string' &&
      typeof value.requestId === 'string' &&
      typeof value.dataUrl === 'string' &&
      typeof value.filename === 'string'
    );
  }

  function isRuntimeAuditResult(value) {
    return (
      value &&
      typeof value === 'object' &&
      value.type === runtimeAuditResultMessage &&
      value.payload &&
      typeof value.payload === 'object' &&
      typeof value.payload.sessionId === 'string' &&
      typeof value.payload.frameId === 'string' &&
      value.payload.check === 'horizontal-overflow' &&
      (value.payload.status === 'pass' || value.payload.status === 'fail') &&
      typeof value.payload.overflowPx === 'number' &&
      (value.payload.scrollbarSuppressedOverflowPx === undefined ||
        typeof value.payload.scrollbarSuppressedOverflowPx === 'number') &&
      (value.payload.scrollbarWidth === undefined ||
        typeof value.payload.scrollbarWidth === 'number') &&
      (value.payload.auditRequestId === undefined ||
        typeof value.payload.auditRequestId === 'string')
    );
  }

  function isRuntimeTrackedNavigation(value) {
    return (
      value &&
      typeof value === 'object' &&
      value.type === runtimeTrackedNavigationMessage &&
      value.payload &&
      typeof value.payload === 'object' &&
      typeof value.payload.sessionId === 'string' &&
      typeof value.payload.frameId === 'string' &&
      typeof value.payload.url === 'string' &&
      (value.payload.navigatedFrameIds === undefined ||
        (Array.isArray(value.payload.navigatedFrameIds) &&
          value.payload.navigatedFrameIds.every((frameId) => typeof frameId === 'string')))
    );
  }
})();
