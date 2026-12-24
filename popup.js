import {
  COLORS, DEFAULT_COLOR, blankRow, cleanRows, effective, emptyConfig,
  fillField, indicator, isSensitive, isValid, lower, originOf, reusable, sameHeaders
} from "./shared.js";

const $ = id => document.getElementById(id);
let tab;
let config = emptyConfig();
let data = {bindings:[], profiles:[], history:[]};
let view = "profiles";
let field = "";
let editing = null;
let undo = null;
let revision = 0;
let dirty = false;

function node(tag, css, text) {
  const el = document.createElement(tag);
  if (css) el.className = css;
  if (text !== undefined) el.textContent = text;
  return el;
}

function action(title, css, fn) {
  const btn = node("button", css, title);
  btn.type = "button";
  btn.addEventListener("click", fn);
  return btn;
}

function dot(color) {
  const el = node("span", "dot");
  el.style.backgroundColor = color;
  return el;
}

function status(message, css = "") {
  $("status").className = css;
  $("status").textContent = message;
}

async function send(type, payload = {}) {
  const res = await chrome.runtime.sendMessage({type, tabId:tab.id, ...payload});
  if (!res?.ok) throw new Error(res?.error || "无法连接扩展，请重新打开弹窗");
  return res;
}

function bindings() {
  const others = data.bindings.filter(t => t.id !== tab.id);
  const headers = effective(config.headers);
  const current = { ...tab, headers, origin:originOf(tab.url), enabled:config.enabled, profile:config.profile,
    outside:config.site && config.site !== data.currentSite };
  return headers.length ? [current,...others] : others;
}

function renderSummary() {
  const rows = effective(config.headers);
  const invalid = config.headers.filter(r => r.enabled && (r.key.trim() || r.value) && !isValid(r)).length;
  const name = config.profile?.name || (rows.length ? "自定义" : "未绑定");
  const outside = config.site && config.site !== data.currentSite;
  const light = indicator(config,data.currentSite,originOf(tab.url));
  const summary = rows.length ? light.label : "输入后自动生效";
  const title = node("strong", "ellipsis", name);
  title.title = name;
  const tag = node("span", "sub", summary);
  if (light.count) tag.classList.add("ok");
  $("current").replaceChildren(dot(config.profile?.color || (rows.length ? DEFAULT_COLOR : "")), title, tag);
  $("enabled").checked = config.enabled;
  $("enabled").disabled = !!outside;
  $("add").disabled = !!outside;
  $("rows").inert = !!outside;
  $("toggleText").textContent = config.enabled ? "本页开启" : "已暂停";
  $("undo").hidden = !undo;
  $("clear").disabled = !cleanRows(config.headers).length;
  $("create").disabled = tab.incognito || !reusable(config.headers).length || invalid > 0;
  $("reload").disabled = outside || !originOf(tab.url) || invalid > 0;
  if (invalid) status(`${invalid} 条无效，未加入规则。请检查 Header Key 或 Value`, "warning");
  else if (outside) status("已离开 " + config.site + "，原配置已暂停。可清空后编辑或选择新组合。","warning");
  else if (config.headers.some(isSensitive)) status("敏感值已遮挡，仅当前页使用，不保存到组合、历史或跨页复制。");
  else if (!config.enabled) status("本页已暂停，恢复后才会附加请求头。");
  else if (rows.length) status((config.inherited === "recent" ? "已沿用最近绑定 · 独立副本" :
    config.inherited ? "已从来源页继承 · 独立副本" : "同站链接自动继承非敏感字段") + " · " + (config.site || data.currentSite), "ok");
  else status("链接优先继承来源页 · 手动新页沿用同主域最近绑定");
}

function renderDefault() {
  const item = data.recent;
  $("defaultRow").hidden = !item;
  if (!item) return;
  const details = item.headers.map(h => h.key+"="+h.value).join(" · ");
  $("defaultLabel").textContent = "新页默认 · " + (item.profile?.name || item.site) + " · " + details;
  $("defaultLabel").title = item.site + " · " + details;
}

function renderRows() {
  if (!config.headers.length) config.headers.push(blankRow());
  $("rows").replaceChildren();
  for (const [i,row] of config.headers.entries()) {
    const line = node("div","columns");
    const check = node("input");
    check.type = "checkbox";
    check.checked = row.enabled;
    check.setAttribute("aria-label", "启用第 " + (i+1) + " 条请求头");
    const key = node("input");
    const value = node("input");
    for (const input of [key,value]) {
      input.type = "text";
      input.spellcheck = false;
      input.autocomplete = "off";
      input.setAttribute("aria-label", (input === key ? "Header Key " : "Header Value ") + (i+1));
    }
    key.placeholder = "如 X-Lane";
    value.placeholder = "Value";
    key.value = row.key;
    value.value = row.value;
    function validate() {
      const type = isSensitive(row) ? "password" : "text";
      if (value.type !== type) value.type = type;
      value.autocomplete = type === "password" ? "new-password" : "off";
      key.classList.toggle("invalid", !!(row.key.trim() || row.value) && !isValid(row));
      line.classList.toggle("inactive", !row.enabled);
    }
    validate();
    check.onchange = () => {
      const next = structuredClone(config);
      next.headers[i].enabled = check.checked;
      delete next.profile;
      apply(next);
    };
    key.oninput = value.oninput = () => {
      row.key = key.value;
      row.value = value.value;
      delete config.profile;
      undo = null;
      validate();
      dirty = true;
      saveEdit();
    };
    key.onchange = value.onchange = finishEdit;
    key.onkeydown = e => { if (e.key === "Enter" && !e.isComposing) value.focus(); };
    value.onkeydown = e => {
      if (e.key === "Enter" && !e.isComposing && i === config.headers.length - 1) addRow();
    };
    const remove = action("×", "remove", () => {
      const headers = config.headers.filter((_,index) => index !== i);
      apply({ enabled:config.enabled, headers });
    });
    remove.setAttribute("aria-label","删除第 " + (i+1) + " 条请求头");
    line.append(check,key,value,remove);
    $("rows").append(line);
  }
}

function addRow() {
  finishEdit();
  config.headers.push(blankRow());
  renderRows();
  $("rows").lastElementChild.children[1].focus();
}

async function saveEdit() {
  // Dispatch immediately, even when the user closes the popup between edits.
  const stamp = ++revision;
  try {
    const result = await send("save",{ config, final:false });
    if (stamp !== revision) return;
    config.site = result.config.site;
    config.origin = result.config.origin;
    delete config.inherited;
    renderSummary();
    renderLibrary();
  } catch (error) {
    if (stamp === revision) status(error.message,"warning");
  }
}

function finishEdit() {
  if (!dirty) return;
  dirty = false;
  const stamp = revision;
  send("remember").then(result => {
    // Do not remove an action button on blur before its click is delivered.
    if (stamp === revision) {
      data = result;
      renderDefault();
    }
  }).catch(err => status(err.message,"warning"));
}

// Closing the toolbar UI must not change the tab's binding. Each edit has
// already sent its save to the worker, which also handles an early teardown.
let closing = false;
let focusCheck;
function closePopup() {
  if (closing) return;
  closing = true;
  clearTimeout(focusCheck);
  finishEdit();
  window.close();
}

// Chrome may report WINDOW_ID_NONE while the toolbar hands focus to its
// popup on macOS. Let that transition finish before dismissing the editor.
function checkFocus() {
  clearTimeout(focusCheck);
  focusCheck = setTimeout(() => {
    if (!document.hasFocus()) closePopup();
  }, 100);
}

$("closePopup").onclick = closePopup;
window.addEventListener("pagehide", finishEdit);
document.addEventListener("visibilitychange", () => {
  // An occluded popup can be marked hidden while the editor still has focus.
  if (document.hidden) finishEdit();
});
window.addEventListener("focus", () => clearTimeout(focusCheck));
window.addEventListener("blur", event => {
  if (event.target === window) checkFocus();
});
chrome.windows.onFocusChanged.addListener(windowId => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) checkFocus();
  else if (tab && windowId !== tab.windowId) closePopup();
});
chrome.tabs.onActivated.addListener(({windowId,tabId}) => {
  if (tab && windowId === tab.windowId && tabId !== tab.id) closePopup();
});

function accept(result) {
  data = result;
  config = structuredClone(result.config);
  renderDefault();
  renderRows();
  renderSummary();
  renderLibrary();
}

async function apply(next, {reload=false, message="", restore=false} = {}) {
  const stamp = ++revision;
  dirty = false;
  const previous = structuredClone(config);
  try {
    const result = await send("save", {config:next, final:true, reload});
    if (stamp !== revision) return;
    if (restore) undo = null;
    else if (!reload) undo = previous;
    accept(result);
    if (message) status(message, "ok");
  } catch (error) {
    if (stamp === revision) {
      renderRows();
      renderSummary();
      status(error.message, "warning");
    }
  }
}

function printRows(parent, rows) {
  for (const row of rows) {
    const pair = node("div","pair");
    const display = row.hidden || isSensitive(row) ? "••••••" : row.value || "（空值）";
    pair.append(node("span","key",row.key),node("span","value",display));
    parent.append(pair);
  }
}

function empty(title, hint) {
  const block = node("div","empty");
  block.append(node("strong","",title),node("span","sub",hint));
  $("library").append(block);
  return block;
}

function item(name, subtitle, color, rows) {
  const line = node("article","item");
  const info = node("div","grow");
  const label = node("div","bar label");
  const primary = node("span","ellipsis",name);
  primary.title = name;
  label.append(dot(color), primary, node("span","sub",subtitle));
  info.append(label);
  printRows(info,rows);
  const controls = node("div","group");
  line.append(info,controls);
  $("library").append(line);
  return controls;
}

function sameProfile(target, profile) {
  return target.profile?.id === profile.id && target.profile.name === profile.name &&
    target.profile.color === profile.color && sameHeaders(target.headers, profile.headers);
}

function showProfiles(list) {
  if (!data.profiles.length) {
    const block = empty("还没有常用组合", "填好本页 Header 后点「存为组合」，关页后仍可复用。");
    if (list.some(t => t.id !== tab.id)) {
      block.append(action("从其他标签页复制 →","link",()=>switchView("bindings")));
    }
    return;
  }
  for (const profile of data.profiles) {
    const bound = list.filter(t => sameProfile(t,profile));
    const here = bound.some(t => t.id === tab.id && t.enabled && !t.outside);
    const meta = {id:profile.id,name:profile.name,color:profile.color};
    const use = reload => apply({enabled:true,headers:profile.headers,profile:meta},
      {reload,message:"已应用「"+profile.name+"」 · 本页独立生效"});
    const label = bound.length ? "已绑定 "+bound.length+" 页" : "暂无绑定";
    const controls = item(profile.name,label,profile.color,profile.headers);
    controls.append(here ? node("span","live","✓ 本页") : action("应用","apply",()=>use(false)));
    if (originOf(tab.url)) controls.append(action("应用并刷新","link",()=>use(true)));
    controls.append(action("编辑","tiny quiet",()=>openProfile(profile)),
      action("删除","tiny quiet",()=>ask("删除组合「"+profile.name+"」？","仅删除本机保存的组合，已绑定的页面继续使用各自的副本。","删除",() =>
        mutate("deleteProfile",{id:profile.id},"已删除组合，已打开的标签页未受影响"))));
  }
}

function showBindings(list) {
  if (!list.length) return empty("暂无绑定","已配置请求头的标签页会显示在这里，包括已暂停的页面。");
  for (const source of list) {
    const here = source.id === tab.id;
    const host = source.origin ? new URL(source.origin).host : "浏览器页面";
    const name = (here ? "本页 · " : "") + (source.profile?.name || source.title || host);
    const subtitle = (source.outside ? "跨站未生效" : source.enabled ? "生效中" : "已暂停") + " · #" + source.id;
    const controls = item(name,subtitle,source.profile?.color || DEFAULT_COLOR,source.headers);
    const info = controls.previousElementSibling;
    const detail = node("div","sub ellipsis",host + (source.profile ? " · " + source.title : ""));
    detail.title = detail.textContent;
    info.children[0].after(detail);
    if (here) {
      controls.append(action("解除","tiny quiet",()=>apply(emptyConfig())));
      continue;
    }
    const headers = source.headers.filter(r => !r.hidden && !isSensitive(r));
    const omitted = headers.length !== source.headers.length;
    if (omitted) info.append(node("div","sub","复制时跳过敏感字段"));
    if (headers.length) {
      controls.append(action(omitted ? "复制可用项" : "复制整组","apply",() => {
        const next = {enabled:true,headers};
        if (!omitted && source.profile) next.profile = source.profile;
        apply(next,{message:"已复制到本页 · 修改不会影响来源页"});
      }));
    }
    controls.append(action("跳转","link",async()=>{
      try { await send("focus",{targetId:source.id}); closePopup(); }
      catch (err) { status(err.message,"warning"); }
    }),action("解除","tiny quiet",()=>ask("解除其他标签页的绑定？",host+" · #"+source.id+" 的本页配置将被清除。常用组合不变。","解除",
      ()=>mutate("unbind",{targetId:source.id},"已解除目标页绑定"))));
  }
}

function fields(list) {
  const groups = new Map();
  function collect(row, source, stored=false) {
    if (row.hidden || isSensitive(row) || !row.value) return;
    const k = lower(row.key);
    if (!groups.has(k)) groups.set(k,new Map());
    const group = groups.get(k);
    if (!group.has(row.value)) group.set(row.value,{key:row.key,value:row.value,labels:new Set()});
    const entry = group.get(row.value);
    if (source) entry.labels.add(source);
    if (stored) entry.stored = true;
  }
  const origin = originOf(tab.url);
  for (const source of list) {
    if (!origin || source.origin !== origin || source.outside) continue;
    for (const row of source.headers) collect(row, source.id === tab.id ? "本页" : "#"+source.id);
  }
  for (const row of data.history) collect(row,"",true);
  for (const profile of data.profiles) {
    for (const row of profile.headers) collect(row,profile.name);
  }
  return groups;
}

function showFields(groups) {
  if (!groups.size) return empty("暂无可复用字段","这里展示同站点的可用值、近期泳道和常用组合中的非敏感字段。");
  if (!groups.has(field)) field = groups.keys().next().value;
  const chips = node("div","chips");
  for (const [key, group] of groups) {
    const chip = action(group.values().next().value.key,"",()=>{field=key;renderLibrary();});
    chip.setAttribute("aria-pressed",String(field === key));
    chips.append(chip);
  }
  $("library").append(chips);
  for (const row of groups.get(field).values()) {
    const line = node("article","item");
    const content = node("div","grow");
    const from = [...row.labels];
    if (row.stored) from.push("同站最近使用");
    content.append(node("div","code",row.value), node("div","sub ellipsis",from.join(" · ")));
    line.append(content);
    if (row.stored) {
      line.append(action("忘记","tiny quiet",()=>mutate("forget",{key:row.key,value:row.value},
        "已移除这条历史，正在使用或存为组合的值仍可选择")));
    }
    const rows = config.site && config.site !== data.currentSite ? [] : config.headers;
    const here = effective(rows).some(r=>lower(r.key)===field && r.value===row.value);
    line.append(here && config.enabled ? node("span","live","✓ 本页") : action("填入","apply",()=>{
      apply({enabled:true, headers:fillField(rows,row)}, {message:"已替换 "+row.key+"，其他字段保持不变"});
    }));
    $("library").append(line);
  }
}

function switchView(name) {
  view = name;
  $("library").scrollTop = 0;
  renderLibrary();
}

function renderLibrary() {
  const list = bindings();
  const groups = fields(list);
  const totals = {profiles:data.profiles.length, bindings:list.length, fields:groups.size};
  for (const btn of $("views").children) {
    btn.setAttribute("aria-pressed",String(btn.dataset.view === view));
    btn.querySelector("span").textContent = totals[btn.dataset.view];
  }
  const scroll = $("library").scrollTop;
  $("library").replaceChildren();
  if (view === "profiles") showProfiles(list);
  else if (view === "bindings") showBindings(list);
  else showFields(groups);
  $("library").scrollTop = scroll;
}

function ask(title, detail, caption, proceed) {
  $("confirmTitle").textContent = title;
  $("confirmText").textContent = detail;
  $("confirm").textContent = caption;
  $("confirm").onclick = () => { $("confirmDialog").close(); proceed(); };
  $("confirmDialog").showModal();
}

async function mutate(type, payload, message) {
  const stamp = ++revision;
  try {
    const result = await send(type,payload);
    if (stamp !== revision) return;
    accept(result);
    status(message,"ok");
  } catch (err) { status(err.message,"warning"); }
}

function previewProfile() {
  const useCurrent = !editing || $("replace").checked;
  const rows = useCurrent ? reusable(config.headers) : editing.headers;
  $("preview").replaceChildren();
  printRows($("preview"),rows);
  $("save").disabled = !rows.length;
  const omitted = useCurrent && effective(config.headers).some(isSensitive);
  $("description").textContent = !rows.length ? "本页没有可保存的非敏感字段" :
    (omitted ? "已排除敏感值。" : "") + "仅在本机保存，已打开的其他页面不受影响。";
}

function openProfile(profile) {
  editing = profile;
  $("formError").textContent = "";
  $("profileTitle").textContent = profile ? "编辑常用组合" : "存为常用组合";
  $("name").value = profile?.name || "";
  $("replaceLabel").hidden = !profile;
  $("replace").checked = false;
  $("colors").replaceChildren();
  const chosen = profile?.color || Object.keys(COLORS)[data.profiles.length % Object.keys(COLORS).length];
  for (const [color,label] of Object.entries(COLORS)) {
    const choice = node("input");
    choice.type = "radio";
    choice.name = "color";
    choice.value = color;
    choice.title = label;
    choice.setAttribute("aria-label",label);
    choice.style.background = color;
    choice.checked = color === chosen;
    $("colors").append(choice);
  }
  previewProfile();
  $("profileDialog").showModal();
  $("name").focus();
}

$("profileForm").onsubmit = async event => {
  event.preventDefault();
  $("save").disabled = true;
  ++revision;
  try {
    const result = await send("saveProfile",{
      id:editing?.id,name:$("name").value,color:$("profileForm").elements.color.value,
      replace:$("replace").checked
    });
    $("profileDialog").close();
    view = "profiles";
    $("library").scrollTop = 0;
    accept(result);
    status("已保存到本机 · 新标签页可直接选用", "ok");
  } catch (err) {
    $("formError").textContent = err.message;
  } finally {
    $("save").disabled = false;
  }
};

$("enabled").onchange = () => apply({...config,enabled:$("enabled").checked});
$("clear").onclick = () => apply(emptyConfig());
$("forgetDefault").onclick = () => mutate("forgetDefault",{},"已清除本站新页默认值，当前绑定不变");
$("undo").onclick = () => { if (undo) apply(undo,{restore:true}); };
$("add").onclick = addRow;
$("reload").onclick = () => apply({...config,enabled:true},{reload:true});
$("create").onclick = () => openProfile(null);
$("cancel").onclick = () => $("profileDialog").close();
$("dismiss").onclick = () => $("confirmDialog").close();
$("replace").onchange = previewProfile;
for (const btn of $("views").children) btn.onclick = () => switchView(btn.dataset.view);

async function start() {
  [tab] = await chrome.tabs.query({active:true,currentWindow:true});
  if (!tab?.id) throw new Error("无法读取当前页");
  const host = originOf(tab.url) ? new URL(tab.url).host : tab.title || "新标签页";
  $("site").textContent = host + " · #" + tab.id;
  const result = await send("read");
  $("content").hidden = false;
  if (!result.profiles.length && result.bindings.some(t => t.id !== tab.id)) view = "bindings";
  else if (!result.profiles.length && result.history.length) view = "fields";
  accept(result);
}
start().catch(err => status(err.message,"warning"));
