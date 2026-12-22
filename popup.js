const DEFAULTS = {
  autoTranslate: true,
  targetLang: "zh-CN",
  autoSubtitles: true,
  asrProvider: "groq",
  asrKey: "",
  asrBase: "",
  asrModel: "",
};
const UI_DEFAULTS = { uiLang: "zh" };

const STRINGS = {
  zh: {
    title: "X 助手",
    screenshot: "框选截图",
    auto: "自动双语翻译",
    lang: "译文语言",
    optZhCn: "简体中文",
    optZhTw: "繁体中文",
    optEn: "英语",
    subAuto: "视频双语字幕",
    asrSummary: "无字幕语音识别",
    badgeReady: "已就绪",
    badgeNative: "仅自带字幕",
    asrProvider: "识别服务",
    optGroq: "Groq（免费极速）",
    optCustom: "自定义 / 本地 Whisper",
    asrKey: "API Key",
    asrKeyOptional: "API Key（本地可留空）",
    asrBase: "接口地址",
    asrModel: "模型名称",
    asrHintGroq: "自带字幕免配置；无字幕推荐免费 Groq Key",
    asrHintOpenai: "使用 OpenAI Whisper 识别无字幕视频",
    asrHintCustom: "支持任意 OpenAI 兼容或本地 Whisper 接口",
    save: "保存",
    saved: "已保存设置",
    saveFail: "保存失败，请重试",
    badUrl: "接口地址需以 http:// 或 https:// 开头",
    permDenied: "未授予该接口访问权限，请重新点击保存并允许",
    foot: "在 X 推文「分享」菜单中使用下载、字幕与导出",
    shotFail: "无法截图这个页面",
    shotStartFail: "无法开始截图",
    htmlLang: "zh-Hans",
  },
  en: {
    title: "X Helper",
    screenshot: "Area Screenshot",
    auto: "Auto-translate",
    lang: "Target language",
    optZhCn: "Simplified Chinese",
    optZhTw: "Traditional Chinese",
    optEn: "English",
    subAuto: "Video bilingual subtitles",
    asrSummary: "Speech-to-text (ASR)",
    badgeReady: "Ready",
    badgeNative: "Captions only",
    asrProvider: "Provider",
    optGroq: "Groq (Free & Fast)",
    optCustom: "Custom / Local Whisper",
    asrKey: "API Key",
    asrKeyOptional: "API Key (optional locally)",
    asrBase: "Base URL",
    asrModel: "Model",
    asrHintGroq: "Native captions work out of the box; Groq is free",
    asrHintOpenai: "Transcribes videos without captions via OpenAI",
    asrHintCustom: "Any OpenAI-compatible or local Whisper server",
    save: "Save",
    saved: "Saved",
    saveFail: "Failed to save, please try again",
    badUrl: "Base URL must start with http:// or https://",
    permDenied: "Permission to access that host was denied",
    foot: "Use Download, Subtitles & Export in any X Share menu",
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

function normalizeProvider(p) {
  return p === "openai" || p === "custom" ? p : "groq";
}

let uiLang = "zh";

function updateAsrFields() {
  const s = STRINGS[uiLang];
  const provider = normalizeProvider(document.getElementById("asrProvider").value);
  const custom = provider === "custom";
  document.getElementById("asrBaseRow").hidden = !custom;
  document.getElementById("asrModelRow").hidden = !custom;
  document.getElementById("asrKeyLabel").textContent = custom ? s.asrKeyOptional : s.asrKey;
  document.getElementById("asrKey").placeholder = provider === "groq" ? "gsk_..." : provider === "openai" ? "sk-..." : "";
  document.getElementById("asrHint").textContent =
    provider === "openai" ? s.asrHintOpenai : custom ? s.asrHintCustom : s.asrHintGroq;

  const key = document.getElementById("asrKey").value.trim();
  const base = document.getElementById("asrBase").value.trim();
  const ready = custom ? !!base : !!key;
  const badge = document.getElementById("asrBadge");
  badge.textContent = ready ? s.badgeReady : s.badgeNative;
  badge.classList.toggle("ready", ready);
}

function applyUiLang(lang) {
  uiLang = normalizeUiLang(lang);
  const s = STRINGS[uiLang];
  document.documentElement.lang = s.htmlLang;
  document.title = s.title;
  document.getElementById("title").textContent = s.title;
  document.getElementById("screenshotLabel").textContent = s.screenshot;
  document.getElementById("autoLabel").textContent = s.auto;
  document.getElementById("langLabel").textContent = s.lang;
  document.getElementById("optZhCn").textContent = s.optZhCn;
  document.getElementById("optZhTw").textContent = s.optZhTw;
  document.getElementById("optEn").textContent = s.optEn;
  document.getElementById("subAutoLabel").textContent = s.subAuto;
  document.getElementById("asrSummaryLabel").textContent = s.asrSummary;
  document.getElementById("asrProviderLabel").textContent = s.asrProvider;
  document.getElementById("optGroq").textContent = s.optGroq;
  document.getElementById("optCustom").textContent = s.optCustom;
  document.getElementById("asrBaseLabel").textContent = s.asrBase;
  document.getElementById("asrModelLabel").textContent = s.asrModel;
  document.getElementById("asrSaveBtn").textContent = s.save;
  document.getElementById("foot").textContent = s.foot;
  for (const b of document.querySelectorAll("#uiLang button")) {
    b.setAttribute("aria-pressed", b.dataset.lang === uiLang ? "true" : "false");
  }
  const asrMsg = document.getElementById("asrMsg");
  if (asrMsg) asrMsg.hidden = true;
  const shotMsg = document.getElementById("screenshotMsg");
  if (shotMsg) shotMsg.hidden = true;
  updateAsrFields();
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
  const subAuto = document.getElementById("autoSubtitles");
  const asrProvider = document.getElementById("asrProvider");
  const asrKey = document.getElementById("asrKey");
  const asrBase = document.getElementById("asrBase");
  const asrModel = document.getElementById("asrModel");
  const asrSaveBtn = document.getElementById("asrSaveBtn");
  const asrMsg = document.getElementById("asrMsg");
  const asrDetails = document.getElementById("asrDetails");

  let saved = DEFAULTS;
  try {
    saved = { ...DEFAULTS, ...(await chrome.storage.local.get(DEFAULTS)) };
  } catch {
    saved = DEFAULTS;
  }
  auto.checked = saved.autoTranslate !== false;
  lang.value = normalizeLang(saved.targetLang);
  subAuto.checked = saved.autoSubtitles !== false;
  asrProvider.value = normalizeProvider(saved.asrProvider);
  asrKey.value = String(saved.asrKey || "");
  asrBase.value = String(saved.asrBase || "");
  asrModel.value = String(saved.asrModel || "");

  // 从视频播放器的「配置语音识别」按钮打开选项页时自动展开配置区。
  if (window.innerWidth >= 420 && asrDetails) asrDetails.open = true;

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
    try { chrome.storage.local.set({ autoTranslate: auto.checked }).catch(() => {}); } catch {}
  });
  lang.addEventListener("change", () => {
    lang.value = normalizeLang(lang.value);
    try { chrome.storage.local.set({ targetLang: lang.value }).catch(() => {}); } catch {}
  });
  subAuto.addEventListener("change", () => {
    try { chrome.storage.local.set({ autoSubtitles: subAuto.checked }).catch(() => {}); } catch {}
  });
  asrProvider.addEventListener("change", () => {
    asrMsg.hidden = true;
    updateAsrFields();
  });

  function showAsrMsg(text, isError) {
    asrMsg.hidden = false;
    asrMsg.textContent = text;
    asrMsg.classList.toggle("error", !!isError);
  }

  asrSaveBtn.addEventListener("click", async () => {
    const s = STRINGS[uiLang];
    const provider = normalizeProvider(asrProvider.value);
    const key = asrKey.value.trim();
    const base = asrBase.value.trim().replace(/\/+$/, "");
    const model = asrModel.value.trim();
    if (provider === "custom" && base) {
      let originPattern = "";
      try {
        const u = new URL(base);
        if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("proto");
        originPattern = u.origin + "/*";
      } catch {
        showAsrMsg(s.badUrl, true);
        return;
      }
      if (chrome.permissions && typeof chrome.permissions.request === "function") {
        try {
          const granted = await chrome.permissions.request({ origins: [originPattern] });
          if (!granted) {
            showAsrMsg(s.permDenied, true);
            return;
          }
        } catch {
          /* 若已在 host_permissions 中可直接放行 */
        }
      }
    }
    try {
      await chrome.storage.local.set({
        asrProvider: provider,
        asrKey: key,
        asrBase: base,
        asrModel: model,
      });
      updateAsrFields();
      showAsrMsg(s.saved, false);
    } catch {
      showAsrMsg(s.saveFail, true);
    }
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
      const res = await chrome.runtime.sendMessage({ type: "xvd-start-screenshot", uiLang });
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
