const FULL_RESOURCE_TYPES = [
  "main_frame",
  "sub_frame",
  "stylesheet",
  "script",
  "image",
  "font",
  "object",
  "xmlhttprequest",
  "ping",
  "csp_report",
  "media",
  "websocket",
  "webtransport",
  "webbundle",
  "other"
];

const FALLBACK_RESOURCE_TYPES = [
  "main_frame",
  "sub_frame",
  "stylesheet",
  "script",
  "image",
  "font",
  "object",
  "xmlhttprequest",
  "ping",
  "media",
  "websocket",
  "other"
];

// RFC 7230 token 校验，避免非法 Header 名导致 DNR 报错
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function storageKey(tabId) {
  return `tab_${tabId}`;
}

function isValidHeaderName(name) {
  return typeof name === "string" && name.length > 0 && HEADER_NAME_RE.test(name);
}

function isValidHeaderValue(value) {
  return typeof value === "string" && !/[\r\n]/.test(value);
}

function sanitizeHeaders(headers) {
  if (!Array.isArray(headers)) return [];
  return headers.map((item) => ({
    enabled: item?.enabled !== false,
    key: typeof item?.key === "string" ? item.key : "",
    value: typeof item?.value === "string" ? item.value : ""
  }));
}

function buildEffectiveHeaders(headers) {
  // 同名 Header（大小写不敏感）按顺序以后者覆盖前者
  const dedupMap = new Map();
  let invalidCount = 0;

  for (const item of headers) {
    const key = item.key.trim();
    const value = item.value;
    if (!key && !value) continue;

    if (!isValidHeaderName(key) || !isValidHeaderValue(value)) {
      if (item.enabled) invalidCount += 1;
      continue;
    }

    if (item.enabled) {
      dedupMap.set(key.toLowerCase(), {
        header: key,
        operation: "set",
        value
      });
    }
  }

  return {
    requestHeaders: Array.from(dedupMap.values()),
    invalidCount
  };
}

async function updateBadge(tabId, enabled, activeCount, totalValidEnabledCount) {
  try {
    if (enabled && activeCount > 0) {
      await chrome.action.setBadgeText({ tabId, text: String(activeCount) });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: "#16a34a" });
    } else if (!enabled && totalValidEnabledCount > 0) {
      await chrome.action.setBadgeText({ tabId, text: "OFF" });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: "#94a3b8" });
    } else {
      await chrome.action.setBadgeText({ tabId, text: "" });
    }
  } catch (_) {
    // 标签页可能已关闭，忽略即可
  }
}

async function applyTabRule(tabId, config) {
  const enabled = config?.enabled !== false;
  const headers = sanitizeHeaders(config?.headers);
  const { requestHeaders, invalidCount } = buildEffectiveHeaders(headers);

  const shouldApply = enabled && requestHeaders.length > 0;
  const makeRule = (resourceTypes) => ({
    id: tabId,
    priority: 1,
    condition: {
      tabIds: [tabId],
      resourceTypes
    },
    action: {
      type: "modifyHeaders",
      requestHeaders
    }
  });

  if (!shouldApply) {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [tabId]
    });
  } else {
    try {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [tabId],
        addRules: [makeRule(FULL_RESOURCE_TYPES)]
      });
    } catch (err) {
      // 兼容较旧版本 Chrome 不识别 webtransport/webbundle 的情况
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [tabId],
        addRules: [makeRule(FALLBACK_RESOURCE_TYPES)]
      });
    }
  }

  const activeCount = shouldApply ? requestHeaders.length : 0;
  await updateBadge(tabId, enabled, activeCount, requestHeaders.length);

  return {
    activeCount,
    validCount: requestHeaders.length,
    invalidCount
  };
}

async function getOtherConfiguredTabs(currentTabId) {
  const allData = await chrome.storage.session.get(null);
  const openTabs = await chrome.tabs.query({});
  const tabMap = new Map(openTabs.map((t) => [t.id, t]));
  const result = [];

  for (const [k, val] of Object.entries(allData)) {
    if (!k.startsWith("tab_")) continue;
    const tid = Number(k.slice(4));
    if (!Number.isInteger(tid) || tid === currentTabId) continue;
    const tab = tabMap.get(tid);
    if (!tab) continue;
    const headers = sanitizeHeaders(val?.headers).filter((h) => h.key.trim() !== "");
    if (headers.length === 0) continue;

    let host = "";
    try {
      host = tab.url ? new URL(tab.url).host : "";
    } catch (_) {
      host = "";
    }

    result.push({
      tabId: tid,
      title: tab.title || host || `Tab #${tid}`,
      host,
      headers
    });
  }

  return result;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    if (message?.type === "GET_TAB_CONFIG") {
      const tabId = message.tabId;
      const key = storageKey(tabId);
      const stored = await chrome.storage.session.get(key);
      const config = stored[key] || { enabled: true, headers: [] };
      const otherTabs = await getOtherConfiguredTabs(tabId);
      sendResponse({ ok: true, config, otherTabs });
      return;
    }

    if (message?.type === "SAVE_TAB_CONFIG") {
      const tabId = message.tabId;
      const config = {
        enabled: message.config?.enabled !== false,
        headers: sanitizeHeaders(message.config?.headers)
      };

      const key = storageKey(tabId);
      const hasAnyContent = config.headers.some((h) => h.key.trim() || h.value);
      if (!hasAnyContent && config.enabled) {
        await chrome.storage.session.remove(key);
      } else {
        await chrome.storage.session.set({ [key]: config });
      }

      const stats = await applyTabRule(tabId, config);
      sendResponse({ ok: true, ...stats });
      return;
    }

    sendResponse({ ok: false, error: "Unknown message type" });
  })().catch((err) => {
    sendResponse({ ok: false, error: err?.message || String(err) });
  });

  return true;
});

// 标签页关闭时自动清理规则和会话配置
chrome.tabs.onRemoved.addListener(async (tabId) => {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [tabId]
    });
  } catch (_) {
    // 忽略
  }
  try {
    await chrome.storage.session.remove(storageKey(tabId));
  } catch (_) {
    // 忽略
  }
});
