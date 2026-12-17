const DEFAULTS = { autoTranslate: true, targetLang: "zh-CN" };
const UI_DEFAULTS = { uiLang: "zh" };

const STRINGS = {
  zh: {
    title: "X 助手",
    screenshot: "框选截图",
    auto: "自动双语翻译",
    lang: "译文语言",
    foot: "在 X 推文「分享」菜单中使用下载与导出",
    shotFail: "无法截图这个页面",
    shotStartFail: "无法开始截图",
    htmlLang: "zh-Hans",
  },
  en: {
    title: "X Helper",
    screenshot: "Area Screenshot",
    auto: "Auto-translate",
    lang: "Target language",
    foot: "Open any X post's Share menu to download or export",
    shotFail: "Can't capture this page",
    shotStartFail: "Couldn't start screenshot",
    htmlLang: "en",
  },
};

function normalizeLang(lang) {
  return lang === "zh-TW" || lang === "en" ? lang : "zh-CN";
}

function normalizeUiLang(lang) {
  return lang === "en" ? "en" : "zh";
}

let uiLang = "zh";

function applyUiLang(lang) {
  uiLang = normalizeUiLang(lang);
  const s = STRINGS[uiLang];
  document.documentElement.lang = s.htmlLang;
  document.title = s.title;
  document.getElementById("title").textContent = s.title;
  document.getElementById("screenshotLabel").textContent = s.screenshot;
  document.getElementById("autoLabel").textContent = s.auto;
  document.getElementById("langLabel").textContent = s.lang;
  document.getElementById("foot").textContent = s.foot;
  for (const b of document.querySelectorAll("#uiLang button")) {
    b.setAttribute("aria-pressed", b.dataset.lang === uiLang ? "true" : "false");
  }
}

function syncArea() {
  try {
    if (chrome.storage.sync) return chrome.storage.sync;
  } catch {
    /* ignore */
  }
  return chrome.storage.local;
}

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
  lang.value = normalizeLang(saved.targetLang);

  let ui = UI_DEFAULTS;
  try {
    ui = { ...UI_DEFAULTS, ...(await syncArea().get(UI_DEFAULTS)) };
  } catch {
    ui = UI_DEFAULTS;
  }
  applyUiLang(ui.uiLang);

  for (const b of document.querySelectorAll("#uiLang button")) {
    b.addEventListener("click", () => {
      applyUiLang(b.dataset.lang);
      try {
        syncArea().set({ uiLang });
      } catch {
        /* ignore */
      }
    });
  }

  auto.addEventListener("change", () => {
    chrome.storage.local.set({ autoTranslate: auto.checked });
  });
  lang.addEventListener("change", () => {
    lang.value = normalizeLang(lang.value);
    chrome.storage.local.set({ targetLang: lang.value });
  });

  try {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (changes.uiLang && (!areaName || areaName === "sync" || areaName === "local")) applyUiLang(changes.uiLang.newValue);
    });
  } catch {
    /* ignore */
  }
});

document.addEventListener("DOMContentLoaded", () => {
  const btn = document.getElementById("screenshotBtn");
  if (!btn) return;
  btn.addEventListener("click", async () => {
    const msg = document.getElementById("screenshotMsg");
    const show = (text) => {
      if (!msg) return;
      msg.hidden = false;
      msg.textContent = text;
    };
    try {
      const res = await chrome.runtime.sendMessage({ type: "xvd-start-screenshot" });
      if (res && res.ok) {
        window.close();
        return;
      }
      show((res && res.message) || STRINGS[uiLang].shotFail);
    } catch {
      show(STRINGS[uiLang].shotStartFail);
    }
  });
});
