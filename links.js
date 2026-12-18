// Injected in the top frame's isolated world only while it has a binding.
// This function is serialized by chrome.scripting: keep it self-contained.
// No header names, values, profile IDs or keys cross into the page.
export function watchLinks(site) {
  const key = "__tabHeadersLinkListener";
  const previous = globalThis[key];
  if (previous) {
    window.removeEventListener("click", previous);
    window.removeEventListener("auxclick", previous);
    delete globalThis[key];
  }
  if (!site) return;

  function inSite(url) {
    const host = url.hostname.replace(/\.$/, "");
    return (url.protocol === "https:" || url.protocol === "http:") &&
      (host === site || host.endsWith("." + site));
  }

  function click(event) {
    if (!event.isTrusted || event.defaultPrevented || !event.cancelable ||
        event.altKey || !inSite(location)) return;
    const middle = event.type === "auxclick" && event.button === 1;
    if (!middle && (event.type !== "click" || event.button !== 0)) return;
    const anchor = event.composedPath().find(el => el instanceof HTMLAnchorElement);
    if (!anchor || !anchor.hasAttribute("href") || anchor.hasAttribute("download") ||
        anchor.relList.contains("opener") || anchor.hasAttribute("ping")) return;
    const modified = middle || event.ctrlKey || event.metaKey;
    const target = anchor.getAttribute("target") ?? document.querySelector("base[target]")?.target;
    if (!modified && (event.shiftKey || target?.toLowerCase() !== "_blank")) return;
    if (modified && target && !["_self", "_blank"].includes(target.toLowerCase())) return;

    let url;
    try { url = new URL(anchor.href); } catch { return; }
    if (!inSite(url) || url.username || url.password) return;
    const active = !modified || event.shiftKey;
    let request;
    try {
      // After a reload the old isolated world may outlive the extension.
      if (!chrome.runtime?.id) return;
      request = chrome.runtime.sendMessage({type:"openBoundLink", url:url.href, active});
    } catch { return; }
    event.preventDefault();
    request.then(result => {
      // Only retry a known rejection before a tab was created. A closed
      // message channel could mean that the navigation already succeeded.
      if (result?.native) window.open(url.href, "_blank", "noopener,noreferrer");
    }).catch(() => {});
  }
  globalThis[key] = click;
  window.addEventListener("click", click);
  window.addEventListener("auxclick", click);
}
