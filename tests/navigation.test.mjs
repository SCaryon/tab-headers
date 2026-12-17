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

test("link gets an independent copy; manual tabs use the most recent explicit binding after restart", async t => {
  const session = storage(), local = storage(), installed = new Map();
  const pages = new Map([
    [21,{id:21,url:"https://a.demo.co.uk/"}],
    [22,{id:22,url:"https://b.demo.co.uk/"}],
    [23,{id:23,url:"https://demo.co.uk.other.com/"}],
    [24,{id:24,url:"https://c.demo.co.uk/"}],
    [25,{id:25,url:"https://b.demo.co.uk/",incognito:true}]
  ]);
  const listeners = {};
  const event = name => ({addListener(fn) { (listeners[name] ??= []).push(fn); }});
  const emit = (name,...args) => listeners[name].forEach(fn=>fn(...args));
  t.mock.method(globalThis,"fetch",async () => ({text:async () => raw}));
  t.mock.timers.enable({apis:["setTimeout"]});
  globalThis.chrome = {
    storage:{session,local},
    action:{async setBadgeText(){},async setBadgeBackgroundColor(){},async setTitle(){}},
    declarativeNetRequest:{
      async getSessionRules() { return structuredClone([...installed.values()]); },
      async updateSessionRules({removeRuleIds,addRules=[]}) {
        for (const id of removeRuleIds) installed.delete(id);
        for (const rule of addRules) {
          assert(!installed.has(rule.id));
          installed.set(rule.id,rule);
        }
      }
    },
    tabs:{
      TAB_ID_NONE:-1,
      async query() { return [...pages.values()]; },
      async get(id) { return pages.get(id); },
      onCreated:event("create"),onRemoved:event("close")
    },
    webNavigation:{onCreatedNavigationTarget:event("target"),onCommitted:event("commit")},
    runtime:{
      getURL:name=>"chrome-extension://demo/"+name, id:"demo", onMessage:event("message"),
      onStartup:event("startup"),onInstalled:event("install")
    }
  };
  t.after(()=>{ delete globalThis.chrome; });
  await import("../background.js");
  const popup = {id:"demo",url:"chrome-extension://demo/popup.html"};
  const send = (tabId,type="read",args={},sender=popup) =>
    new Promise(resolve=>emit("message",{type,tabId,...args},sender,resolve));
  const save = (id,config) => send(id,"save",{config,final:true});
  const link = (tabId,sourceTabId=21) =>
    emit("target",{sourceTabId,tabId,sourceFrameId:0,url:pages.get(tabId).url});
  const resume = (id,key=session.db.navigationKey) => {
    const url = "chrome-extension://demo/handoff.html#"+key+"/"+pages.get(id).url;
    return send(id,"continueNavigation",{},{id:"demo",tab:pages.get(id),frameId:0,url});
  };

  assert((await save(21,sample)).ok);
  const first = [...installed.values()].find(r=>r.condition.requestDomains && r.condition.tabIds);
  assert.deepEqual(first.condition.requestDomains,["demo.co.uk"]);
  assert.deepEqual(first.condition.topDomains,["demo.co.uk"]);
  assert.deepEqual(installed.get(1).condition.requestMethods,["get"]);
  link(22);
  link(23);
  link(25);
  assert.deepEqual((await send(22)).config.headers,[sample.headers[0]]);
  assert.equal((await send(23)).config.headers.length,0);
  assert.equal((await send(25)).config.headers.length,0);

  await save(22,{enabled:true,headers:[row("X-Lane","red")]});
  link(22);
  assert.equal((await send(22)).config.headers[0].value,"red");
  assert.equal((await send(21)).config.headers[0].value,"blue");
  link(24,22);
  assert.equal((await send(24)).config.headers[0].value,"red");
  emit("close",24);
  await save(21,{...sample,enabled:false});
  link(24);
  await resume(24);
  assert.equal((await send(24)).config.headers.length,0);
  assert.equal((await resume(24,"invalid-key")).ok,false);
  for (const id of pages.keys()) emit("close",id);
  await send(24);
  assert(!JSON.stringify(local.db).includes("fake"));

  // Model Chrome clearing both session storage and tab-specific rules.
  installed.clear();
  for (const key of Object.keys(session.db)) delete session.db[key];
  emit("startup");
  await send(21);
  assert.deepEqual(installed.get(1).condition.requestDomains,["demo.co.uk"]);
  assert((await resume(24)).ok);
  assert.equal((await send(24)).config.headers[0].value,"red");
  assert.equal((await send(24)).config.inherited,"recent");
  await save(21,sample);
  link(22,24);
  assert.equal((await send(22)).config.headers[0].value,"red");
  assert.equal(local.db.siteDefaults[0].headers[0].value,"blue");
  emit("close",22);
  await send(24,"forgetDefault");
  await resume(22);
  assert.equal((await send(22)).config.headers.length,0);
  emit("close",24);
  emit("close",21);
  await send(21);
  assert.equal(installed.size,0);
});
