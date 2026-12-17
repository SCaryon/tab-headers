// Use a bundled Public Suffix List, including PRIVATE entries. No browsing
// data or lookups leave the extension. IDN rules use the same encoding as URL.
let rules;
export function parseSuffixes(text) {
  const list = new Set();
  for (const line of text.split("\n")) {
    const rule = line.trim();
    if (!rule || rule.startsWith("//")) continue;
    const prefix = rule.startsWith("!") ? "!" : rule.startsWith("*.") ? "*." : "";
    const name = rule.slice(prefix.length);
    list.add(prefix + (/[^\x00-\x7f]/.test(name) ? new URL("https://" + name).hostname : name));
  }
  if (!list.has("co.uk") || !list.has("github.io")) throw new Error("域名后缀表不完整");
  return list;
}

export function siteOf(hostname, list) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host.includes(".") || host.startsWith("[") || /^[\d.]+$/.test(host)) return host;
  const parts = host.split(".");
  for (let i = 0; i < parts.length; i++) {
    const tail = parts.slice(i).join(".");
    if (list.has("!" + tail)) return tail;
    if (list.has(tail) || list.has("*." + parts.slice(i+1).join("."))) {
      return parts.slice(Math.max(0,i-1)).join(".");
    }
  }
  return parts.slice(-2).join(".");
}

export async function siteFor(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return ""; }
  if (!["http:", "https:"].includes(parsed.protocol)) return "";
  rules ||= fetch(chrome.runtime.getURL("public_suffix_list.dat"))
    .then(response => response.text()).then(parseSuffixes);
  return siteOf(parsed.hostname, await rules);
}
