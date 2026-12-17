import { effective, isSensitive, originOf, reusable } from "./shared.js";
import { siteFor } from "./site.js";

const dnr = chrome.declarativeNetRequest;
const session = chrome.storage.session;
const local = chrome.storage.local;
const gateId = 1;
const handoff = chrome.runtime.getURL("handoff.html");
const resources = dnr.ResourceType ? Object.values(dnr.ResourceType)
  : ["main_frame","sub_frame","stylesheet","script","image","font","object",
     "xmlhttprequest","ping","csp_report","media","websocket","other"];
const starts = new Map();
let gateActive;

// Domains are calculated from the page that the user actually configured.
// Re-evaluate both sides: a page that has since navigated away can't lend
// its previous site's settings to its new neighbours.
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

// Store only a safe copy of explicit selections. Opening links, re-opening
// the popup or navigating an inherited tab must not change the site default.
export async function rememberDefault(config) {
  if (config.inherited || !config.enabled || !config.site) return;
  const headers = reusable(config.headers);
  if (!headers.length || headers.some(h=>!h.value.trim())) return;
  const recent = await defaults();
  const item = {site:config.site, headers};
  if (config.profile && headers.length === effective(config.headers).length) item.profile = config.profile;
  const old = recent.find(x=>x.site===item.site);
  if (JSON.stringify(old) === JSON.stringify(item)) return;
  await local.set({siteDefaults:[item,...recent.filter(x=>x.site!==item.site)]});
  if (!old) await rebuildGate();
}

export async function forgetDefault(site) {
  const recent = await defaults();
  await local.set({siteDefaults:recent.filter(x=>x.site!==site)});
  await rebuildGate();
}

function tabRules(id, config, used) {
  if (!config.enabled || !config.site) return [];
  const rules = [];
  let free = gateId + 1;
  function add(rows, condition) {
    if (!rows.length) return;
    while (used.has(free)) free++;
    rules.push({
      id:free++, priority:1,
      condition:{tabIds:[id], resourceTypes:resources, ...condition},
      action:{type:"modifyHeaders", requestHeaders:rows.map(({key,value}) =>
        ({header:key, operation:"set", value}))}
    });
  }
  // Restrict destinations as well as the top-level page. Even an immediate
  // 302 out of scope must not carry the inherited header on the next hop.
  add(reusable(config.headers), {requestDomains:[config.site], topDomains:[config.site]});
  if (config.origin) {
    add(effective(config.headers).filter(isSensitive), {
      urlFilter:"|" + config.origin + "/", topDomains:[new URL(config.origin).hostname]
    });
  }
  return rules;
}

// Chrome can start the first network request before tabs.onCreated finishes.
// Hold only first GET navigations to a site with a binding. No request is replayed and no
// header is ever attached by this shared redirect rule. It carries a random
// session identifier so a web page cannot supply arbitrary redirect URLs.
async function makeGate(rules) {
  const sites = (await defaults()).map(item=>item.site);
  const roots = [...new Set([...sites,...rules.flatMap(r=>r.condition.requestDomains || [])])].sort();
  if (!roots.length) return null;
  const tabs = await chrome.tabs.query({});
  const excluded = new Set([chrome.tabs.TAB_ID_NONE]);
  for (const tab of tabs) {
    if (originOf(tab.url)) excluded.add(tab.id);
  }
  for (const rule of rules) excluded.add(rule.condition.tabIds[0]);
  const condition = {
    resourceTypes:["main_frame"], requestMethods:["get"],
    requestDomains:roots, excludedTabIds:[...excluded].sort((a,b)=>a-b),
    regexFilter:"^https?://.+"
  };
  let {navigationKey} = await session.get("navigationKey");
  if (!navigationKey) {
    navigationKey = crypto.randomUUID();
    await session.set({navigationKey});
  }
  const regexSubstitution = handoff + "#" + navigationKey + "/\\0";
  return {id:gateId, priority:2, condition, action:{type:"redirect", redirect:{regexSubstitution}}};
}

export async function rebuildGate() {
  const current = await dnr.getSessionRules();
  const rule = await makeGate(current.filter(r=>r.id!==gateId));
  if (rule || current.some(r=>r.id===gateId)) {
    await dnr.updateSessionRules({removeRuleIds:[gateId],addRules:rule ? [rule] : []});
  }
  gateActive = !!rule;
}

// All calls are serialized with popup saves. Allocate rule IDs independently
// from tab IDs, so the navigation gate and the two different scopes cannot collide.
export async function changeRule(id, config) {
  const current = await dnr.getSessionRules();
  const previous = current.find(r => r.id === gateId);
  const other = current.filter(r => r.id !== gateId && !r.condition.tabIds?.includes(id));
  const removeRuleIds = current.filter(r => r.condition.tabIds?.includes(id)).map(r=>r.id);
  const addRules = tabRules(id,config,new Set(other.map(r=>r.id)));
  if (!removeRuleIds.length && !addRules.length) return;
  const next = await makeGate([...other,...addRules]);
  if (previous) removeRuleIds.push(gateId);
  if (next) addRules.push(next);
  await dnr.updateSessionRules({removeRuleIds, addRules});
  gateActive = !!next;
}

async function excludeTab(id) {
  if (gateActive === false) return;
  const gate = (await dnr.getSessionRules()).find(r=>r.id === gateId);
  gateActive = !!gate;
  if (!gate || gate.condition.excludedTabIds.includes(id)) return;
  gate.condition.excludedTabIds.push(id);
  await dnr.updateSessionRules({removeRuleIds:[gateId], addRules:[gate]});
}

export function registerNavigation({run, readConfig, commit, showBadge}) {
  async function inherit(id, info, url) {
    if (!originOf(url) || (await readConfig(id)).headers.length) return;
    if (!info) {
      const tab = await chrome.tabs.get(id);
      if (tab.incognito) return;
      const site = await siteFor(url);
      const last = (await defaults()).find(item=>item.site===site);
      if (last) await commit(id,{...last,headers:reusable(last.headers),enabled:true,
        origin:originOf(url),inherited:"recent"});
      return;
    }
    if (!info.source || Date.now() - info.time > 30000) return;
    const source = await readConfig(info.source);
    if (!source.site || !source.enabled) return;
    const [parent, target] = await Promise.all([info.source,id].map(i=>chrome.tabs.get(i)));
    const copy = await inheritedConfig(source,parent,target,url);
    if (copy) await commit(id,copy);
  }

  function rememberTarget(id, source, url) {
    if (!Number.isInteger(source) || source < 0 || source === id) return;
    const before = starts.get(id);
    const info = {source, url:originOf(url) ? url : before?.url, time:Date.now()};
    starts.set(id,info);
    setTimeout(()=>{ if (starts.get(id) === info) starts.delete(id); },30000);
    if (info.url) run(()=>inherit(id, info, info.url));
  }

  chrome.tabs.onCreated.addListener(tab=>{
    const url = tab.pendingUrl || tab.url;
    if (!url || url === "about:blank" || originOf(url)) rememberTarget(tab.id,tab.openerTabId,url);
  });
  chrome.webNavigation.onCreatedNavigationTarget.addListener(details=>{
    if (details.sourceFrameId === 0 && (originOf(details.url) || details.url==="about:blank")) {
      rememberTarget(details.tabId,details.sourceTabId,details.url);
    }
  });
  chrome.webNavigation.onCommitted.addListener(({tabId,frameId,url})=>{
    if (frameId !== 0 || url.startsWith(handoff)) return;
    starts.delete(tabId);
    run(async()=>{
      if (originOf(url)) await excludeTab(tabId);
      const config = await readConfig(tabId);
      if (config.headers.length) await showBadge(tabId,config,url);
    });
  });
  chrome.tabs.onRemoved.addListener(id=>starts.delete(id));
  // Rebuild only the domain list on browser startup. Headers stay local
  // until attached to the concrete ID of a new tab.
  chrome.runtime.onStartup.addListener(()=>run(rebuildGate));
  chrome.runtime.onInstalled.addListener(()=>run(rebuildGate));

  // Only the top-level, bundled handoff page can continue a gated request.
  return async sender => {
    const id = sender.tab?.id;
    const {navigationKey} = await session.get("navigationKey");
    const prefix = handoff + "#" + navigationKey + "/";
    const ref = [sender.url,sender.tab?.url].find(x => x?.startsWith(prefix));
    if (!navigationKey || !ref || sender.frameId !== 0 || !Number.isInteger(id)) {
      throw new Error("无效的跳转");
    }
    const url = new URL(ref.slice(prefix.length));
    if (!originOf(url.href) || url.username || url.password) throw new Error("无效的网页地址");
    const info = starts.get(id);
    // Chrome strips fragments from network requests. Use the original
    // fragment only when it belongs to this exact navigation.
    if (info?.url && info.url.split("#")[0] === url.href.split("#")[0]) {
      url.hash = new URL(info.url).hash;
    }
    try {
      await inherit(id, info, url.href);
    } catch {
      // The opener may already have been closed. Continue without copying.
    }
    starts.delete(id);
    await excludeTab(id);
    return {url:url.href};
  };
}
