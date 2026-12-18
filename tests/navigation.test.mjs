// Run with Node 22.12+ using: node --test tests/navigation.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseSuffixes, siteOf } from "../site.js";
import { indicator } from "../shared.js";

const raw = readFileSync(new URL("../public_suffix_list.dat", import.meta.url), "utf8");

test("registrable sites include wildcard exceptions and private suffixes", () => {
  const list = parseSuffixes(raw);
  for (const [name, site] of Object.entries({
    "a.example.co.uk":"example.co.uk",
    "yo.example.co.uk.unrelated.test":"unrelated.test",
    "img.one.github.io":"one.github.io",
    "two.github.io":"two.github.io",
    "localhost":"localhost",
    "127.0.0.1":"127.0.0.1",
    "[::1]":"[::1]",
    "api.city.kawasaki.jp":"city.kawasaki.jp",
    "x.y.z.ck":"y.z.ck",
    "a.www.ck":"www.ck"
  })) assert.equal(siteOf(name,list),site,name);
});

function storage() {
  const db = {};
  return {
    db,
    async get(key) {
      if (key === null) return structuredClone(db);
      if (typeof key === "string") return structuredClone({[key]:db[key]});
      return structuredClone({...key,...db});
    },
    async set(values) { Object.assign(db, structuredClone(values)); },
    async remove(key) { delete db[key]; }
  };
}

const row = (key, value, enabled=true) => ({key,value,enabled});
const sample = {
  enabled:true,
  headers:[row("X-Lane","blue"),row("X-Preview","on",false),row("X-Test-Token","fake")]
};

test("badge follows actual scope and pause state", () => {
  const config = {...sample,site:"example.com",origin:"https://a.example.com"};
  assert.equal(indicator(config,config.site,config.origin).count,2);
  assert.equal(indicator(config,config.site,"https://b.example.com").count,1);
  assert.equal(indicator(config,config.site,config.origin).text,"ON");
  assert.equal(indicator({...config,enabled:false},config.site,config.origin).text,"OFF");
  assert.equal(indicator(config,"other.example","https://other.example").text,"—");
  assert.equal(indicator({...config,headers:[]},config.site,config.origin).text,"—");
});

test("prepared defaults and explicit source tabs stay independent", async t => {
  const session = storage(), local = storage(), installed = new Map();
  const normal = id => ({id, index:id, windowId:1, url:"https://a.demo.co.uk/home"});
  const blank = id => ({...normal(id), url:"chrome://newtab/"});
  const pages = new Map([normal(21),normal(22),normal(23),blank(24),blank(25),
    {...blank(26),incognito:true}].map(tab=>[tab.id,tab]));
  const listeners = {};
  const event = name => ({addListener(fn) { (listeners[name] ??= []).push(fn); }});
  const emit = (name,...args) => listeners[name].forEach(fn=>fn(...args));
  t.mock.method(globalThis,"fetch",async () => ({text:async () => raw}));
  t.mock.timers.enable({apis:["setTimeout"]});
  const rules = id => [...installed.values()].filter(rule=>rule.condition.tabIds.includes(id));
  const value = id => rules(id).map(r=>r.action.requestHeaders[0].value);
  const navigations = [];
  let nextId = 100;
  globalThis.chrome = {
    storage:{session,local:{...local,async setAccessLevel(){}}},
    action:{async setBadgeText(){},async setBadgeBackgroundColor(){},async setTitle(){}},
    scripting:{async executeScript({args}) { assert(!JSON.stringify(args).includes("fake")); }},
    declarativeNetRequest:{
      async getSessionRules() { return structuredClone([...installed.values()]); },
      async updateSessionRules({removeRuleIds,addRules=[]}) {
        for (const id of removeRuleIds) installed.delete(id);
        for (const rule of addRules) {
          assert(!installed.has(rule.id));
          assert.equal(rule.action.type,"modifyHeaders");
          assert(rule.condition.tabIds.length);
          installed.set(rule.id,rule);
        }
      }
    },
    tabs:{
      async query() { return [...pages.values()]; },
      async get(id) { return pages.get(id); },
      async create(opts) {
        const tab = {id:nextId++,...opts};
        pages.set(tab.id,tab);
        emit("create",tab);
        return tab;
      },
      async update(id,opts) {
        navigations.push({id,from:pages.get(id).url,opts,received:value(id)});
        Object.assign(pages.get(id),opts);
        return pages.get(id);
      },
      onCreated:event("create"),onUpdated:event("update"),onRemoved:event("close")
    },
    webNavigation:{onCreatedNavigationTarget:event("target"),onBeforeNavigate:event("before"),
      onCommitted:event("commit")},
    runtime:{
      getURL:name=>"chrome-extension://demo/"+name,id:"demo",onMessage:event("message"),
      onStartup:event("startup"),onInstalled:event("install")
    }
  };
  t.after(()=>{ delete globalThis.chrome; });
  installed.set(1, {id:1,priority:2,condition:{excludedTabIds:[21,22]},action:{type:"redirect"}});
  installed.set(2, {id:2,priority:1,condition:{tabIds:[21]},action:{type:"modifyHeaders"}});
  await import("../background.js");
  const popup = {id:"demo",url:"chrome-extension://demo/popup.html"};
  const send = (tabId,type="read",args={},sender=popup) =>
    new Promise(resolve=>emit("message",{type,tabId,...args},sender,resolve));
  const save = (id,config) => send(id,"save",{config,final:true});
  const open = (id,url,active=true) => send(999,"openBoundLink",{url,active},
    {id:"demo",tab:pages.get(id),url:pages.get(id).url,frameId:0});
  const dest = "https://b.demo.co.uk/child?q=1#anchor";
  const manual = async id => {
    emit("before",{frameId:0,tabId:id,url:dest});
    pages.get(id).url=dest;
    emit("commit",{frameId:0,tabId:id,url:dest,documentId:"doc-"+id});
    return (await send(id)).config;
  };

  await send(21);
  assert.equal(installed.size,0, "remove obsolete session rules even without onInstalled");
  assert((await save(21,sample)).ok);
  assert.deepEqual(value(21),["blue","fake"]);
  assert.deepEqual(value(23),[]);
  assert.deepEqual(value(24),["blue"]);
  assert.deepEqual(value(26),[]);
  assert.deepEqual(rules(24)[0].condition.requestDomains,["demo.co.uk"]);
  assert.deepEqual(rules(24)[0].condition.topDomains,["demo.co.uk"]);
  assert.equal((await manual(24)).inherited,"recent");
  assert((await save(22,{enabled:true,headers:[row("X-Lane","red")]})).ok);
  assert.deepEqual(value(24),["blue"]);
  assert.deepEqual(value(25),["red"]);
  assert.deepEqual(value(21),["blue","fake"]);
  assert.deepEqual(value(22),["red"]);

  // With two background tabs, Chrome's selected opener can disagree with
  // the actual navigation source. Never use that hint or the red default.
  pages.set(31,{...normal(31),url:"about:blank",openerTabId:22});
  emit("create",pages.get(31));
  await send(22);
  assert.deepEqual(value(31),[], "do not guess the source from the selected tab");
  emit("target",{tabId:31,sourceTabId:21,sourceFrameId:0,url:dest});
  await send(22);
  assert.deepEqual(value(31),["blue"]);
  assert.deepEqual(rules(31)[0].condition.requestDomains,["demo.co.uk"]);
  assert.equal((await manual(31)).inherited,"source");
  assert.deepEqual(value(31),["blue"]);
  assert(rules(31)[0].condition.resourceTypes.includes("xmlhttprequest"));
  pages.set(32,{...normal(32),url:"about:blank",openerTabId:22});
  emit("create",pages.get(32));
  emit("target",{tabId:32,sourceTabId:22,sourceFrameId:0,url:"about:blank"});
  emit("commit",{frameId:0,tabId:32,url:"chrome://version/"});
  await send(22);
  assert.deepEqual(value(32),[]);
  assert.equal((await manual(32)).headers.length,0);
  pages.set(33,{...normal(33),url:"about:blank",openerTabId:21});
  emit("create",pages.get(33));
  emit("target",{tabId:33,sourceTabId:22,sourceFrameId:0,url:"about:blank"});
  assert.equal((await manual(33)).inherited,"source");
  assert.deepEqual(value(33),["red"]);

  // Same destination, overlapping clicks, no site default leaking into either.
  await Promise.all([open(21,dest),open(22,dest,false),open(21,dest)]);
  assert.deepEqual(navigations.map(n=>n.received),[["blue"],["red"],["blue"]]);
  assert(navigations.every(n=>n.from==="about:blank" && n.opts.url===dest));
  assert.equal(navigations[1].opts.active,false);
  assert.equal(local.db.siteDefaults[0].headers[0].value,"red");
  assert(!JSON.stringify(local.db).includes("fake"));
  await open(21,"https://unrelated.com/");
  await open(21,"javascript:void(0)");
  await open(21,"https://b.demo.co.uk.attacker.com/");
  assert.equal(navigations.length,3);
  await save(21,{...sample,enabled:false});
  await open(21,dest);
  assert.equal(navigations.length,3);
  assert.deepEqual(value(21),[]);
  assert.deepEqual(value(100),["blue"]);
  emit("close",100);
  await send(22);
  assert.deepEqual(value(100),[]);

  // A fallback notification must not overwrite an explicit binding.
  emit("target",{tabId:24,sourceTabId:22,sourceFrameId:0,url:dest});
  await send(22);
  assert.deepEqual(value(24),["blue"]);
  // A blank tab's defaults cannot stick to an unrelated first visit.
  emit("before",{frameId:0,tabId:25,url:"https://elsewhere.com/"});
  pages.get(25).url="https://elsewhere.com/";
  await send(22);
  assert.deepEqual(value(25),[]);

  installed.clear();
  for (const key of Object.keys(session.db)) delete session.db[key];
  pages.set(27,blank(27));
  emit("startup");
  await send(21);
  assert.deepEqual(value(27),["red"]);
  assert.equal((await manual(27)).headers[0].value,"red");
  pages.set(28,blank(28));
  emit("create",pages.get(28));
  await send(21);
  assert.deepEqual(value(28),["red"]);
  await send(27,"forgetDefault");
  assert.deepEqual(value(28),[]);
  assert.deepEqual(value(27),["red"]);
});
