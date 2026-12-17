import {
  COLORS, DEFAULT_COLOR, RECENT_KEYS, badgeLabel, cleanRows, effective,
  emptyConfig, isSensitive, isValid, lower, originOf, reusable, sameHeaders
} from "./shared.js";

const session = chrome.storage.session;
const local = chrome.storage.local;
const keyFor = id => "tab_" + id;
const resourceTypes = chrome.declarativeNetRequest.ResourceType
  ? Object.values(chrome.declarativeNetRequest.ResourceType)
  : ["main_frame", "sub_frame", "stylesheet", "script", "image", "font", "object",
     "xmlhttprequest", "ping", "csp_report", "media", "websocket", "other"];

async function readConfig(id) {
  const key = keyFor(id);
  return (await session.get(key))[key] || emptyConfig();
}

async function changeRule(id, config) {
  const rows = config.enabled ? effective(config.headers) : [];
  const addRules = rows.length ? [{
    id, priority: 1,
    condition: {tabIds: [id], resourceTypes},
    action: {
      type: "modifyHeaders",
      requestHeaders: rows.map(({key, value}) => ({header: key, operation: "set", value}))
    }
  }] : [];
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id], addRules });
}

async function showBadge(id, config) {
  const rows = effective(config.headers);
  const badge = rows.length ? badgeLabel(config) : "";
  const color = config.enabled ? config.profile?.color || DEFAULT_COLOR : "#64748b";
  const summary = rows.map(row => row.key + " = " + (isSensitive(row) ? "••••" : row.value)).join("\n");
  const title = ["Tab Headers（仅当前标签页生效）", config.profile?.name, !config.enabled && "已暂停", summary]
    .filter(Boolean).join("\n").slice(0, 450);
  await Promise.all([
    chrome.action.setBadgeBackgroundColor({tabId:id, color}),
    chrome.action.setBadgeText({tabId:id, text:badge}),
    chrome.action.setTitle({tabId:id, title})
  ]);
}

async function commit(id, raw) {
  const headers = cleanRows(raw.headers);
  const config = headers.length ? { enabled:raw.enabled !== false, headers } : emptyConfig();
  if (raw.profile && effective(headers).length) config.profile = { ...raw.profile };
  const before = await readConfig(id);
  try {
    await changeRule(id, config);
  } catch {
    // Chrome can include a header value in its rejection. Never echo it into the UI.
    throw new Error("浏览器拒绝了请求头，原规则保持不变。请检查名称和内容");
  }
  try {
    if (headers.length) await session.set({ [keyFor(id)]:config });
    else await session.remove(keyFor(id));
  } catch (error) {
    await changeRule(id, before);
    throw error;
  }
  await showBadge(id, config);
  return config;
}

// Only explicitly allowed, non-sensitive fields are written automatically.
// The most recent value is recorded on commit of an edit, never on each keystroke.
async function remember(tab, config) {
  const origin = originOf(tab.url);
  if (tab.incognito || !origin || !config.enabled) return;
  const items = reusable(config.headers).filter(row =>
    RECENT_KEYS.has(lower(row.key)) && row.value.trim() && row.value.length <= 256
  ).map(({key,value}) => ({origin,key,value}));
  if (!items.length) return;
  const {history=[]} = await local.get("history");
  const counts = new Map();
  const seen = new Set();
  const updated = [...items, ...history].filter(item => {
    const group = JSON.stringify([item.origin, lower(item.key)]);
    const identity = JSON.stringify([group, item.value]);
    const n = counts.get(group) || 0;
    if (seen.has(identity) || n >= 8) return false;
    counts.set(group, n+1);
    seen.add(identity);
    return true;
  }).slice(0, 120);
  if (JSON.stringify(updated) !== JSON.stringify(history)) await local.set({history:updated});
}

async function snapshot(tab) {
  const [all, tabs, saved] = await Promise.all([
    session.get(null), chrome.tabs.query({}), local.get({profiles:[],history:[]})
  ]);
  const config = all[keyFor(tab.id)] || emptyConfig();
  const bindings = [];
  for (const other of tabs) {
    if (tab.incognito !== other.incognito) continue;
    const data = all[keyFor(other.id)];
    if (!data) continue;
    const rows = effective(data.headers);
    if (!rows.length) continue;
    // The popup gets only masked data for secrets on other tabs.
    bindings.push({
      id:other.id, index:other.index, title:other.title, windowId:other.windowId,
      origin:originOf(other.url), enabled:data.enabled, profile:data.profile,
      headers:rows.map(row => isSensitive(row) ? {...row, value:"••••••", hidden:true} : row)
    });
  }
  const origin = originOf(tab.url);
  const history = tab.incognito ? [] : saved.history.filter(row => row.origin === origin && !isSensitive(row));
  return { config, bindings, history, profiles:saved.profiles };
}

async function saveProfile(tab, message) {
  const {profiles=[]} = await local.get("profiles");
  const old = profiles.find(p => p.id === message.id);
  if (message.id && !old) throw new Error("该组合已删除，请重新打开弹窗");
  const name = message.name.trim();
  if (!name || name.length > 24) throw new Error("请输入 1 到 24 个字符的组合名");
  if (profiles.some(p => p.id !== message.id && lower(p.name) === lower(name))) {
    throw new Error("组合名已存在，请改名或编辑原组合");
  }
  const config = await readConfig(tab.id);
  const updateRows = !old || message.replace;
  const headers = updateRows ? reusable(config.headers) : old.headers;
  if (!headers.length) throw new Error("没有可保存的非敏感字段");
  if (updateRows && config.headers.some(row => row.enabled && !isValid(row))) {
    throw new Error("请先修正无效的请求头");
  }
  const meta = {
    id:old?.id || crypto.randomUUID(), name,
    color:Object.hasOwn(COLORS, message.color) ? message.color : DEFAULT_COLOR
  };
  const profile = { ...meta, headers };
  const updated = old ? profiles.map(p => p.id === old.id ? profile : p) : [profile,...profiles];
  await local.set({profiles:updated});
  // Never overwrite live copies when editing a library entry. Only label the
  // current page if its effective contents match what has just been saved.
  const matches = sameHeaders(effective(config.headers), headers);
  if (matches && (updateRows || config.profile?.id === old?.id)) {
    await commit(tab.id, {...config, profile:meta});
  }
}

async function removeTab(id) {
  await chrome.declarativeNetRequest.updateSessionRules({removeRuleIds:[id]});
  await session.remove(keyFor(id));
}

async function handle(message) {
  const tab = await chrome.tabs.get(message.tabId);
  switch (message.type) {
    case "read":
      break;
    case "save": {
      const config = await commit(tab.id, message.config);
      if (message.final) await remember(tab, config);
      if (message.reload) await chrome.tabs.reload(tab.id);
      if (!message.final) return {config};
      break;
    }
    case "remember":
      await remember(tab, await readConfig(tab.id));
      break;
    case "saveProfile":
      if (tab.incognito) throw new Error("无痕窗口不保存组合");
      await saveProfile(tab, message);
      break;
    case "deleteProfile": {
      const {profiles=[]} = await local.get("profiles");
      await local.set({profiles:profiles.filter(p => p.id !== message.id)});
      break;
    }
    case "forget": {
      const {history=[]} = await local.get("history");
      const origin = originOf(tab.url);
      await local.set({history:history.filter(r => !(r.origin === origin &&
        lower(r.key) === lower(message.key) && r.value === message.value))});
      break;
    }
    case "focus":
    case "unbind": {
      const target = await chrome.tabs.get(message.targetId);
      if (tab.incognito !== target.incognito || target.id === tab.id) throw new Error("目标页面不可用");
      if (message.type === "focus") {
        await chrome.tabs.update(target.id, {active:true});
        await chrome.windows.update(target.windowId, {focused:true});
        return {};
      }
      await commit(target.id, emptyConfig());
      break;
    }
    default: throw new Error("未知操作");
  }
  return snapshot(tab);
}

// A closing popup must not drop a final edit behind a slower save. Serialize
// short mutations here, including cross-window edits and tab removal.
let queue = Promise.resolve();
function run(task) {
  const pending = queue.then(task);
  queue = pending.catch(() => {});
  return pending;
}
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !Number.isInteger(message.tabId)) return false;
  run(() => handle(message)).then(
    data => reply({ ok:true, ...data }),
    err => reply({ ok:false, error:err.message || "操作失败" })
  );
  return true;
});
chrome.tabs.onRemoved.addListener(id => { run(() => removeTab(id)); });
