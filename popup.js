const DEFAULTS = { autoTranslate: true, targetLang: "zh-CN" };

document.addEventListener("DOMContentLoaded", async () => {
  const auto = document.getElementById("autoTranslate");
  const lang = document.getElementById("targetLang");
  let saved = DEFAULTS;
  try {
    saved = { ...DEFAULTS, ...(await chrome.storage.local.get(DEFAULTS)) };
  } catch {
    saved = DEFAULTS;
  }
  auto.checked = saved.autoTranslate !== false;
  lang.value = saved.targetLang === "zh-TW" ? "zh-TW" : "zh-CN";

  auto.addEventListener("change", () => {
    chrome.storage.local.set({ autoTranslate: auto.checked });
  });
  lang.addEventListener("change", () => {
    chrome.storage.local.set({ targetLang: lang.value === "zh-TW" ? "zh-TW" : "zh-CN" });
  });
});

document.addEventListener("DOMContentLoaded", () => {
  const btn = document.getElementById("screenshotBtn");
  if (!btn) return;
  btn.addEventListener("click", async () => {
    const msg = document.getElementById("screenshotMsg");
    try {
      const res = await chrome.runtime.sendMessage({ type: "xvd-start-screenshot" });
      if (res && res.ok) {
        window.close();
        return;
      }
      if (msg) {
        msg.hidden = false;
        msg.textContent = (res && res.message) || "无法截图这个页面";
      }
    } catch {
      if (msg) {
        msg.hidden = false;
        msg.textContent = "无法开始截图";
      }
    }
  });
});
