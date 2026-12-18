import { effective, isSensitive, originOf, reusable } from "./shared.js";
import { siteFor } from "./site.js";
import { watchLinks } from "./links.js";

const dnr = chrome.declarativeNetRequest;
const local = chrome.storage.local;
const resources = dnr.ResourceType ? Object.values(dnr.ResourceType)
  : ["main_frame","sub_frame","stylesheet","script","image","font","object",
     "xmlhttprequest","ping","csp_report","media","websocket","other"];
// Use priorities distinct from pre-1.1.2 rules, which can survive a reload.
const BLANK = 10;
const BOUND = 20;
const sources = new Map();
const hooks = new Map();

// Only a browser new-tab page can be prepared with per-site defaults.
// about:blank is also used by window.open and must NOT get a default.
export function manualTab(tab) {
  const ntp = /^chrome(?:-search)?:\/\/(?:newtab|new-tab-page|local-ntp)(?:[/?#]|$)/i;
  return !tab.incognito && (ntp.test(tab.url) || ntp.test(tab.pendingUrl));
}

export async function inheritedConfig(source, parent, target, url) {
  if (!source.enabled || !source.site || parent.id === target.id ||
      parent.incognito !== target.incognito || !originOf(url)) return null;
  const headers = reusable(source.headers);
  if (!headers.length || await siteFor(parent.url) !== source.site ||
      await siteFor(url) !== source.site) return null;
  const copy = {enabled:true, headers:structuredClone(headers), site:source.site,
    origin:originOf(url), inherited:"source"};
  if (source.profile && effective(source.headers).length === headers.length) {
    copy.profile = {...source.profile};
  }
  return copy;
}

export async function defaults() {
  return (await local.get("siteDefaults")).siteDefaults || [];
}

// Only explicit bindings update the next manual tab. Navigating a child
// must never change what the next independent browser tab will receive.
export async function rememberDefault(config) {
  if (config.inherited || !config.enabled || !config.site) return;
  const headers = reusable(config.headers);
  if (!headers.length || headers.some(h=>!h.value.trim())) return;
  const recent = await defaults();
  const item = {site:config.site, headers};
  if (config.profile && headers.length === effective(config.headers).length) item.profile = config.profile;
  const old = recent.find(x=>x.site===item.site);
  if (JSON.stringify(old) === JSON.stringify(item)) return;
  const next = [item,...recent.filter(x=>x.site!==item.site)];
  await local.set({siteDefaults:next});
  await updateBlankRules(next);
}

export async function forgetDefault(site) {
  const next = (await defaults()).filter(x=>x.site!==site);
  await local.set({siteDefaults:next});
  await updateBlankRules(next);
}

function modify(priority, tabIds, headers, match) {
  return {
    priority, condition:{tabIds, resourceTypes:resources, ...match},
    action:{type:"modifyHeaders", requestHeaders:headers.map(({key,value}) =>
      ({header:key, operation:"set", value}))}
  };
}

function domainMatch(site) {
  return {requestDomains:[site], topDomains:[site]};
}

function tabRules(id, config) {
  if (!config.enabled || !config.site) return [];
  const rules = [];
  const safe = reusable(config.headers);
  const sensitive = effective(config.headers).filter(isSensitive);
  if (safe.length) rules.push(modify(BOUND,[id],safe,domainMatch(config.site)));
  if (sensitive.length && config.origin) {
    rules.push(modify(BOUND,[id],sensitive,{
      urlFilter:"|" + config.origin + "/", topDomains:[new URL(config.origin).hostname]
    }));
  }
  return rules;
}

// Allocate IDs within this extension's session rules. Simultaneous saves,
// blank-tab preparation and adoption are serialized by the worker queue.
async function replaceRules(current, removed, added) {
  if (!removed.length && !added.length) return;
  const used = new Set(current.map(rule=>rule.id));
  let id = 1;
  for (const rule of added) {
    if (rule.id) continue;
    while (used.has(id)) id++;
    rule.id = id++;
  }
  await dnr.updateSessionRules({removeRuleIds:removed.map(rule=>rule.id), addRules:added});
}

// A single rule per site, with a positive list of still-empty tab IDs.
// Never install a site-wide fallback on unknown, paused or existing tabs.
function preparedRules(recent, ids) {
  if (!ids.size) return [];
  const after = [];
  for (const item of recent) {
    const headers = reusable(item.headers);
    if (!item.site || !headers.length) continue;
    after.push(modify(BLANK,[...ids],headers,{
      ...domainMatch(item.site), requestMethods:["get"]
    }));
  }
  return after;
}

async function updateBlankRules(recent, addId) {
  const current = await dnr.getSessionRules();
  const before = current.filter(rule=>rule.priority===BLANK && rule.action.type==="modifyHeaders");
  const ids = new Set(before.flatMap(rule=>rule.condition.tabIds || []));
  if (addId !== undefined) ids.add(addId);
  else {
    for (const tab of await chrome.tabs.query({})) {
      if (manualTab(tab)) ids.add(tab.id);
    }
  }
  for (const rule of current) {
    if (rule.priority === BOUND) for (const id of rule.condition.tabIds || []) ids.delete(id);
  }
  await replaceRules(current,before,preparedRules(recent,ids));
}

// Developer reloads can leave the previous version's DNR session rules in
// Chrome even after its extension pages have been removed. Drop redirects
// immediately, then reconcile from the live session, not old rule IDs.
async function restoreRules() {
  const installed = await dnr.getSessionRules();
  const redirects = installed.filter(r=>r.action.type==="redirect");
  await replaceRules(installed,redirects,[]);
  const [tabs, stored, recent] = await Promise.all([
    chrome.tabs.query({}), chrome.storage.session.get(null), defaults()
  ]);
  const next = [], blanks = new Set();
  for (const tab of tabs) {
    const config = stored["tab_"+tab.id];
    if (config?.headers?.length) next.push(...tabRules(tab.id,config));
    else if (manualTab(tab)) blanks.add(tab.id);
  }
  const previous = installed.filter(r=>r.action.type!=="redirect");
  await replaceRules(previous, previous, [...next,...preparedRules(recent,blanks)]);
}

export async function changeRule(id, config) {
  const current = await dnr.getSessionRules();
  const removed = current.filter(rule=>rule.condition.tabIds?.includes(id));
  const added = tabRules(id,config);
  // Atomically detach just this ID from any shared blank-tab rules. Other
  // blank tabs retain their defaults, even if this tab is paused or cleared.
  for (const rule of removed) {
    const tabIds = rule.condition.tabIds.filter(t=>t!==id);
    if (tabIds.length) added.push({...rule,condition:{...rule.condition,tabIds}});
  }
  await replaceRules(current,removed,added);
}

export async function syncLinks(tab, config, documentId) {
  const site = config.enabled && config.site && reusable(config.headers).length &&
    await siteFor(tab.url) === config.site ? config.site : "";
  if (!originOf(tab.url)) return;
  if (!documentId && hooks.get(tab.id) === site) return;
  if (!site && documentId) return;
  const target = documentId ? {tabId:tab.id, documentIds:[documentId]} : {tabId:tab.id,frameIds:[0]};
  try {
    await chrome.scripting.executeScript({
      target, func:watchLinks, args:[site], world:"ISOLATED", injectImmediately:true
    });
    hooks.set(tab.id,site);
  } catch {
    // Restricted Chrome pages and documents already replaced by another
    // navigation retain native behaviour. The network rules stay in effect.
    hooks.delete(tab.id);
  }
}

function usableTarget(url) {
  try {
    const dest = new URL(url);
    return originOf(url) && !dest.username && !dest.password;
  } catch { return false; }
}

// The isolated script can request a link, never a tab ID or any header
// values. Resolve the parent and its current binding entirely in the worker.
export async function openBoundLink(sender, message, {readConfig,commit}) {
  if (sender.frameId !== 0 || !Number.isInteger(sender.tab?.id) ||
      !usableTarget(message.url) || !originOf(sender.url)) return {native:true};
  const parent = await chrome.tabs.get(sender.tab.id);
  if (originOf(parent.url) !== originOf(sender.url)) return {native:true};
  const source = await readConfig(parent.id);
  const site = await siteFor(parent.url);
  if (!site || source.site !== site || site !== await siteFor(message.url) ||
      !source.enabled || !reusable(source.headers).length) return {native:true};

  // Start in the background. No target HTTP request is possible until
  // updateSessionRules resolves. Do not retry or reload the destination.
  const child = await chrome.tabs.create({
    windowId:parent.windowId, index:parent.index+1, active:false, url:"about:blank"
  });
  try {
    const copy = await inheritedConfig(source,parent,child,message.url);
    if (!copy) throw new Error("无法复制来源页配置");
    await commit(child.id,copy);
    if (parent.groupId >= 0) {
      await chrome.tabs.group({tabIds:[child.id], groupId:parent.groupId}).catch(()=>{});
    }
    const live = await chrome.tabs.get(child.id);
    const current = live.pendingUrl || live.url;
    if (current && current !== "about:blank") return {};
    await chrome.tabs.update(child.id,{url:message.url,active:message.active===true});
    return {};
  } catch {
    // Close only our own unused blank. Never replace a tab that has moved on.
    const live = await chrome.tabs.get(child.id).catch(()=>null);
    if (live && (live.pendingUrl || live.url) === "about:blank") {
      await chrome.tabs.remove(child.id).catch(()=>{});
      return {native:true};
    }
    return {};
  }
}

export function registerNavigation({run, readConfig, commit, showBadge}) {
  async function arm(id) {
    sources.delete(id);
    if ((await readConfig(id)).headers.length) return;
    const recent = await defaults();
    if (recent.length) await updateBlankRules(recent,id);
  }

  // Native popups, browser menus and scripted opens cannot be paused by
  // webNavigation. Install the actual source's copy as soon as it is known.
  async function adopt(id, url, sourceId) {
    if (!originOf(url)) return;
    if (Number.isInteger(sourceId)) {
      const [current, source, parent, child] = await Promise.all([
        readConfig(id), readConfig(sourceId), chrome.tabs.get(sourceId), chrome.tabs.get(id)
      ]);
      if (current.headers.length) return;
      const copy = await inheritedConfig(source,parent,child,url);
      if (copy) return commit(id,copy);
      return changeRule(id,{enabled:false});
    }
    const pending = (await dnr.getSessionRules()).filter(rule=>
      rule.priority===BLANK && rule.condition.tabIds?.includes(id));
    if (!pending.length || (await readConfig(id)).headers.length) return;
    const site = await siteFor(url);
    const last = (await defaults()).find(item=>item.site===site);
    if (!last || !pending.some(rule=>rule.condition.requestDomains.includes(site)) ||
        (await chrome.tabs.get(id)).incognito) return changeRule(id,{enabled:false});
    await commit(id,{...last,headers:reusable(last.headers),enabled:true,
      origin:originOf(url),inherited:"recent"});
  }

  chrome.tabs.onCreated.addListener(tab=>{
    if (manualTab(tab)) run(()=>arm(tab.id));
  });
  chrome.tabs.onUpdated.addListener((id,change,tab)=>{
    if ((change.url || change.status==="complete") && manualTab(tab)) run(()=>arm(id));
  });
  // tabs.onCreated.openerTabId can point to a different selected tab.
  // Only the navigation event identifies the actual originating document.
  chrome.webNavigation.onCreatedNavigationTarget.addListener(details=>{
    const {tabId, sourceTabId, sourceFrameId, url} = details;
    if (sourceFrameId !== 0 || !Number.isInteger(sourceTabId) ||
        sourceTabId < 0 || sourceTabId === tabId) return;
    if (originOf(url)) {
      run(()=>adopt(tabId,url,sourceTabId));
    } else if (!url || url === "about:blank") {
      sources.set(tabId,sourceTabId);
    }
  });
  chrome.webNavigation.onBeforeNavigate.addListener(({tabId,frameId,url})=>{
    if (frameId || !originOf(url)) return;
    const source = sources.get(tabId);
    run(()=>adopt(tabId,url,source));
  });
  chrome.webNavigation.onCommitted.addListener(({tabId,frameId,url,documentId})=>{
    if (frameId || url === "about:blank") return;
    const source = sources.get(tabId);
    sources.delete(tabId);
    hooks.delete(tabId);
    run(async()=>{
      if (originOf(url)) await adopt(tabId,url,source);
      const config = await readConfig(tabId);
      if (config.headers.length) {
        await showBadge(tabId,config,url);
        await syncLinks({id:tabId,url},config,documentId);
      }
    });
  });
  chrome.tabs.onRemoved.addListener(id=>{
    sources.delete(id);
    hooks.delete(id);
  });
  const restore = ()=>run(restoreRules);
  restore();
  chrome.runtime.onStartup.addListener(restore);
  chrome.runtime.onInstalled.addListener(restore);
}
