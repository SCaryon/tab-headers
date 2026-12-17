// This packaged page holds a new GET navigation until its tab-specific DNR
// rule is installed. The worker validates the navigation; no headers arrive here.
if (window === window.top) {
  chrome.runtime.sendMessage({type:"continueNavigation"}).then(response => {
    if (!response?.ok) throw new Error();
    location.replace(response.url);
  }).catch(() => {
    document.getElementById("status").textContent = "无法确认来源，请从原页面重新打开链接。";
  });
}
