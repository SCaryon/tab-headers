const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

let currentTabId = null;
let otherTabsCache = [];
let state = {
  enabled: true,
  headers: []
};
let saveTimer = null;
let isSaving = false;
let needsResave = false;

const tabMetaEl = document.getElementById("tabMeta");
const tabEnabledEl = document.getElementById("tabEnabled");
const mainEl = document.querySelector(".main");
const headerListEl = document.getElementById("headerList");
const addBtn = document.getElementById("addBtn");
const clearBtn = document.getElementById("clearBtn");
const copyWrapper = document.getElementById("copyWrapper");
const copyFromSelect = document.getElementById("copyFromSelect");
const statusBarEl = document.getElementById("statusBar");

function isValidKey(key) {
  const trimmed = key.trim();
  return trimmed === "" || HEADER_NAME_RE.test(trimmed);
}

function setStatus(text, type = "normal") {
  statusBarEl.textContent = text;
  statusBarEl.className = "status-bar";
  if (type === "active") statusBarEl.classList.add("active");
  if (type === "warn") statusBarEl.classList.add("warn");
}

function renderList() {
  mainEl.classList.toggle("disabled", !state.enabled);
  headerListEl.innerHTML = "";

  if (state.headers.length === 0) {
    state.headers.push({ enabled: true, key: "", value: "" });
  }

  state.headers.forEach((item, index) => {
    const row = document.createElement("div");
    row.className = "header-row";

    const check = document.createElement("input");
    check.type = "checkbox";
    check.className = "row-check";
    check.checked = item.enabled !== false;
    check.addEventListener("change", () => {
      state.headers[index].enabled = check.checked;
      scheduleSave(0);
    });

    const keyInput = document.createElement("input");
    keyInput.type = "text";
    keyInput.className = "row-input";
    keyInput.placeholder = "如 X-Lane";
    keyInput.value = item.key || "";
    keyInput.spellcheck = false;
    if (!isValidKey(keyInput.value)) {
      keyInput.classList.add("invalid");
    }
    keyInput.addEventListener("input", () => {
      state.headers[index].key = keyInput.value;
      keyInput.classList.toggle("invalid", !isValidKey(keyInput.value));
      scheduleSave(80);
    });
    keyInput.addEventListener("blur", flushPendingSave);
    keyInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        valInput.focus();
      }
    });

    const valInput = document.createElement("input");
    valInput.type = "text";
    valInput.className = "row-input";
    valInput.placeholder = "Value";
    valInput.value = item.value || "";
    valInput.spellcheck = false;
    valInput.addEventListener("input", () => {
      state.headers[index].value = valInput.value;
      scheduleSave(80);
    });
    valInput.addEventListener("blur", flushPendingSave);
    valInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && index === state.headers.length - 1) {
        addRow(true);
      }
    });

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "row-del";
    delBtn.title = "删除此行";
    delBtn.textContent = "×";
    delBtn.addEventListener("click", () => {
      state.headers.splice(index, 1);
      renderList();
      scheduleSave(0);
    });

    row.append(check, keyInput, valInput, delBtn);
    headerListEl.appendChild(row);
  });
}

function addRow(focusNew = false) {
  state.headers.push({ enabled: true, key: "", value: "" });
  renderList();
  if (focusNew) {
    const inputs = headerListEl.querySelectorAll(".header-row:last-child .row-input");
    if (inputs[0]) inputs[0].focus();
  }
}

function scheduleSave(delayMs = 100) {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (delayMs <= 0) {
    saveNow();
    return;
  }
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, delayMs);
}

async function saveNow() {
  if (currentTabId === null) return;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (isSaving) {
    needsResave = true;
    return;
  }

  isSaving = true;
  try {
    const snapshot = {
      enabled: state.enabled,
      headers: state.headers.map((h) => ({ ...h }))
    };
    const res = await chrome.runtime.sendMessage({
      type: "SAVE_TAB_CONFIG",
      tabId: currentTabId,
      config: snapshot
    });

    if (!res?.ok) {
      setStatus(`应用失败：${res?.error || "未知错误"}`, "warn");
      return;
    }

    if (res.invalidCount > 0) {
      setStatus(`有 ${res.invalidCount} 条非法 Header Key（仅支持英文/数字/连字符等标准字符），已生效 ${res.activeCount} 条`, "warn");
    } else if (!snapshot.enabled) {
      setStatus("已暂停：当前标签页未附加自定义 Header");
    } else if (res.activeCount > 0) {
      setStatus(`仅当前标签页生效 · 已注入 ${res.activeCount} 条请求 Header`, "active");
    } else {
      setStatus("未配置有效 Header · 输入 Key 和 Value 后自动生效");
    }
  } catch (err) {
    setStatus(`保存失败：${err?.message || String(err)}`, "warn");
  } finally {
    isSaving = false;
    if (needsResave) {
      needsResave = false;
      saveNow();
    }
  }
}

function flushPendingSave() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
    saveNow();
  }
}

window.addEventListener("pagehide", flushPendingSave);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    flushPendingSave();
  }
});

function renderOtherTabs(otherTabs) {
  otherTabsCache = otherTabs || [];
  if (otherTabsCache.length === 0) {
    copyWrapper.classList.add("hidden");
    return;
  }

  copyWrapper.classList.remove("hidden");
  copyFromSelect.innerHTML = `<option value="">从其他标签页复制...</option>`;
  for (const t of otherTabsCache) {
    const opt = document.createElement("option");
    opt.value = String(t.tabId);
    const label = t.host ? `${t.host} (#${t.tabId})` : `${t.title.slice(0, 20)} (#${t.tabId})`;
    opt.textContent = `${label} · ${t.headers.length}条`;
    copyFromSelect.appendChild(opt);
  }
}

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || typeof tab.id !== "number") {
    tabMetaEl.textContent = "无法获取当前标签页";
    setStatus("当前页面不支持注入 Header", "warn");
    return;
  }

  currentTabId = tab.id;
  let hostLabel = "";
  try {
    const url = new URL(tab.url || "");
    hostLabel = url.host || url.protocol;
  } catch (_) {
    hostLabel = tab.title || "";
  }
  tabMetaEl.textContent = `Tab #${tab.id}${hostLabel ? ` · ${hostLabel}` : ""}`;

  const res = await chrome.runtime.sendMessage({
    type: "GET_TAB_CONFIG",
    tabId: currentTabId
  });

  if (res?.ok && res.config) {
    state = {
      enabled: res.config.enabled !== false,
      headers: Array.isArray(res.config.headers) ? res.config.headers : []
    };
    renderOtherTabs(res.otherTabs);
  }

  tabEnabledEl.checked = state.enabled;
  renderList();
  await saveNow();
}

tabEnabledEl.addEventListener("change", () => {
  state.enabled = tabEnabledEl.checked;
  mainEl.classList.toggle("disabled", !state.enabled);
  scheduleSave(0);
});

addBtn.addEventListener("click", () => addRow(true));

clearBtn.addEventListener("click", () => {
  state.headers = [{ enabled: true, key: "", value: "" }];
  renderList();
  scheduleSave(0);
});

copyFromSelect.addEventListener("change", () => {
  const targetId = Number(copyFromSelect.value);
  if (!targetId) return;
  const source = otherTabsCache.find((t) => t.tabId === targetId);
  if (source && Array.isArray(source.headers)) {
    state.headers = source.headers.map((h) => ({ ...h }));
    state.enabled = true;
    tabEnabledEl.checked = true;
    renderList();
    scheduleSave(0);
  }
  copyFromSelect.value = "";
});

init();
