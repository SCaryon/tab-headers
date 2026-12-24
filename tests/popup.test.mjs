// Exercise the real popup handlers with a small DOM and extension API stub.
import assert from "node:assert/strict";
import test from "node:test";

class Control extends EventTarget {
  children = [];
  style = {};
  classList = {add() {}, toggle() {}};
  setAttribute() {}
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
}

async function popup(t, enabled = true) {
  t.mock.timers.enable({apis:["setTimeout"]});
  const controls = new Map();
  function getElementById(id) {
    if (!controls.has(id)) controls.set(id,new Control());
    return controls.get(id);
  }
  const win = new EventTarget(), doc = new EventTarget();
  const events = {}, calls = [];
  const event = name => ({addListener(fn) { events[name] = fn; }});
  const tab = {id:12, windowId:8, url:"https://test.example/"};
  const config = {enabled,site:"test.example",origin:"https://test.example",
    headers:[{key:"X-Popup-Check",value:"mint",enabled:true}]};
  let closed = 0;
  win.close = () => { closed++; };
  globalThis.window = win;
  globalThis.document = Object.assign(doc,{getElementById,createElement:()=>new Control(),hasFocus:()=>true});
  globalThis.chrome = {
    windows:{WINDOW_ID_NONE:-1,onFocusChanged:event("focus")},
    tabs:{query:async()=>[tab],onActivated:event("activate")},
    runtime:{async sendMessage(message) {
      calls.push(structuredClone(message));
      return {ok:true,config,bindings:[],profiles:[],history:[],currentSite:config.site};
    }}
  };
  t.after(()=>{ delete globalThis.window; delete globalThis.document; delete globalThis.chrome; });
  await import("../popup.js?case=" + encodeURIComponent(t.name));
  assert.notEqual(getElementById("status").className,"warning",getElementById("status").textContent);
  assert.equal(getElementById("enabled").checked,enabled);
  assert.equal(getElementById("rows").children.length,1);
  return {win,doc,events,calls,getElementById,closed:()=>closed};
}

test("switching tabs only closes the popup in its own window",async t=>{
  const p=await popup(t);
  p.events.activate({windowId:9,tabId:13});
  p.events.activate({windowId:8,tabId:12});
  p.events.focus(8);
  p.win.dispatchEvent(new Event("blur")); // Focus still inside the editor.
  t.mock.timers.tick(150);
  assert.equal(p.closed(),0);
  p.events.activate({windowId:8,tabId:13});
  assert.equal(p.closed(),1);
  assert.deepEqual(p.calls,[{type:"read",tabId:12}]);
});

test("transient focus changes and visibility alone do not dismiss the editor",async t=>{
  const p=await popup(t);
  p.doc.hasFocus=()=>false;
  p.events.focus(-1);
  p.win.dispatchEvent(new Event("blur"));
  t.mock.timers.tick(40);
  p.doc.hasFocus=()=>true;
  p.win.dispatchEvent(new Event("focus"));
  p.events.focus(-1);
  p.doc.hidden=true;
  p.doc.dispatchEvent(new Event("visibilitychange"));
  t.mock.timers.tick(150);
  assert.equal(p.closed(),0);
});

for (const [reason,trigger] of Object.entries({
  "close button":p=>p.getElementById("closePopup").onclick(),
  "leaving Chrome":p=>{p.doc.hasFocus=()=>false; p.events.focus(-1);},
  "another Chrome window":p=>p.events.focus(9),
  "window blur":p=>{p.doc.hasFocus=()=>false; p.win.dispatchEvent(new Event("blur"));}
})) {
  test(reason+" closes once and leaves a paused binding alone",async t=>{
    const p=await popup(t,false);
    trigger(p);
    t.mock.timers.tick(150);
    assert.equal(p.closed(),1);
    p.events.focus(-1);
    p.win.dispatchEvent(new Event("pagehide"));
    assert.equal(p.closed(),1);
    assert.deepEqual(p.calls,[{type:"read",tabId:12}]);
  });
}

test("last edit is dispatched to the original tab before closing",async t=>{
  const p=await popup(t);
  const value=p.getElementById("rows").children[0].children[2];
  value.value="rose";
  value.oninput();
  p.events.activate({windowId:8,tabId:13});
  p.win.dispatchEvent(new Event("pagehide"));
  assert.equal(p.closed(),1);
  assert.deepEqual(p.calls.map(m=>[m.type,m.tabId]),[["read",12],["save",12],["remember",12]]);
  assert.equal(p.calls[1].config.headers[0].value,"rose");
  assert.equal(p.calls[1].config.enabled,true);
});
