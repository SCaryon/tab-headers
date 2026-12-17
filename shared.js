export const COLORS = {
  "#08785d": "松绿", "#225cc4": "海蓝", "#7140b8": "紫罗兰",
  "#b7530a": "琥珀", "#bd3457": "玫红", "#45546c": "石板灰"
};
export const DEFAULT_COLOR = Object.keys(COLORS)[0];
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
export const RECENT_KEYS = new Set(["x-lane", "x-swimlane", "x-matrix-lane", "x-env", "x-preview", "x-environment"]);

export const blankRow = () => ({ key: "", value: "", enabled: true });
export const emptyConfig = () => ({ enabled: true, headers: [] });
export const lower = key => key.trim().toLowerCase();

export function isSensitive({key, value}) {
  return /auth|cookie|token|secret|session|api[-_]?key|pass(word|wd)?|credential|signature|csrf|xsrf|jwt|private|access[-_]?key|(^|[-_])key($|[-_])/i.test(key)
    || /^\s*(?:Bearer\s|Basic\s|eyJ[\w-]+\.[\w-]+\.)/i.test(value);
}

export function isValid({key, value}) {
  return TOKEN.test(key.trim()) && !/[\0\r\n]/.test(value);
}

export function cleanRows(rows) {
  return rows.map(({key, value, enabled}) => ({
    key: key.trim(), value, enabled: enabled !== false
  })).filter(row => row.key || row.value);
}

// This is the same set shown as active in the UI and passed to DNR.
// A disabled duplicate never shadows an enabled row.
export function effective(rows) {
  const map = new Map();
  for (const row of rows) {
    if (row.enabled && isValid(row)) map.set(lower(row.key), row);
  }
  return [...map.values()];
}

export function reusable(rows) {
  return effective(rows).filter(row => !isSensitive(row));
}

export function sameHeaders(a, b) {
  return a.length === b.length && a.every((row,i) =>
    lower(row.key) === lower(b[i].key) && row.value === b[i].value);
}

export function originOf(url) {
  try {
    const site = new URL(url);
    return ["http:", "https:"].includes(site.protocol) ? site.origin : "";
  } catch {
    return "";
  }
}

export function indicator(config, site, origin) {
  const headers = effective(config.headers);
  const inactive = {text:"—", color:"#64748b", label:"未绑定", count:0};
  if (!headers.length) return inactive;
  if (!site || site !== config.site) return {...inactive,label:"不在绑定站点"};
  if (!config.enabled) return {...inactive,text:"OFF",color:"#b45309",label:"已暂停"};
  const count = headers.filter(r=>origin===config.origin || !isSensitive(r)).length;
  if (!count) return {...inactive,label:"不在绑定来源"};
  return {text:"ON", color:"#078346", label:count+" 条生效", count};
}

// Replacing a single key does not discard any unrelated headers.
export function fillField(rows, item) {
  const out = cleanRows(rows).filter(row => lower(row.key) !== lower(item.key));
  return [...out, { key: item.key, value: item.value, enabled: true }];
}
