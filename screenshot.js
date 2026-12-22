// 框选截图（v1.5.0）：极简无按钮设计——拖动鼠标框选区域，松手即自动保存 PNG 并复制到剪贴板；Esc 或右键取消。

(function xvdScreenshot() {
  if (globalThis.__XVD_SHOT_LOADED) return;
  globalThis.__XVD_SHOT_LOADED = true;

  const MIN_SIZE = 4;

  const SHOT_STRINGS = {
    zh: {
      hint: "拖动框选区域，松手即保存并复制 · Esc 取消",
      savedBoth: "已保存并复制截图",
      savedOnly: "已保存截图",
      copiedOnly: "已复制截图",
      saveFail: "截图保存失败，请重试",
    },
    en: {
      hint: "Drag to select — release to save & copy · Esc to cancel",
      savedBoth: "Screenshot saved & copied",
      savedOnly: "Screenshot saved",
      copiedOnly: "Screenshot copied",
      saveFail: "Couldn't save screenshot, please try again",
    },
  };
  let shotLang = "zh";
  function st(key) {
    return (SHOT_STRINGS[shotLang] || SHOT_STRINGS.zh)[key];
  }
  async function loadShotLang() {
    try {
      const sync = typeof chrome !== "undefined" && chrome.storage ? chrome.storage.sync || chrome.storage.local : null;
      if (!sync) return "zh";
      const saved = await sync.get({ uiLang: "zh" });
      return saved && saved.uiLang === "en" ? "en" : "zh";
    } catch {
      return "zh";
    }
  }

  // 依屏幕缩放比例，把 CSS 像素的选取范围换算成截图图片上的像素范围。
  function cropRect(sel, naturalWidth, naturalHeight, viewWidth, viewHeight) {
    const nw = Math.max(1, Number(naturalWidth) || 1);
    const nh = Math.max(1, Number(naturalHeight) || 1);
    const vw = Math.max(1, Number(viewWidth) || 1);
    const vh = Math.max(1, Number(viewHeight) || 1);
    const s = sel || { x: 0, y: 0, w: 1, h: 1 };
    const sx = nw / vw;
    const sy = nh / vh;
    let x = Math.round((Number(s.x) || 0) * sx);
    let y = Math.round((Number(s.y) || 0) * sy);
    let w = Math.round((Number(s.w) || 1) * sx);
    let h = Math.round((Number(s.h) || 1) * sy);
    x = Math.max(0, Math.min(x, nw - 1));
    y = Math.max(0, Math.min(y, nh - 1));
    w = Math.max(1, Math.min(w, nw - x));
    h = Math.max(1, Math.min(h, nh - y));
    return { x, y, w, h };
  }

  function normalizeSelection(x1, y1, x2, y2, viewWidth, viewHeight) {
    const clamp = (v, max) => Math.max(0, Math.min(v, max));
    const ax = clamp(x1, viewWidth);
    const ay = clamp(y1, viewHeight);
    const bx = clamp(x2, viewWidth);
    const by = clamp(y2, viewHeight);
    return { x: Math.min(ax, bx), y: Math.min(ay, by), w: Math.abs(bx - ax), h: Math.abs(by - ay) };
  }

  function screenshotName(date = new Date()) {
    const pad = (n) => String(n).padStart(2, "0");
    return `screenshot_${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.png`;
  }

  globalThis.__XVD_SHOT_API = { cropRect, normalizeSelection, screenshotName };

  if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.onMessage) return;
  if (typeof document === "undefined") return;

  let active = null;

  function show(dataUrl, lang) {
    shotLang = lang === "en" ? "en" : "zh";
    if (active) active.close();
    const doc = document;
    const host = doc.createElement("div");
    host.id = "xvd-screenshot-host";
    host.setAttribute("translate", "no");
    host.className = "notranslate";
    host.style.cssText = "all:initial;position:fixed;inset:0;z-index:2147483647;";
    const shadow = host.attachShadow ? host.attachShadow({ mode: "open" }) : host;

    const style = doc.createElement("style");
    style.textContent = `
      .wrap{position:fixed;inset:0;cursor:crosshair;user-select:none;-webkit-user-select:none;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei","Noto Sans SC",sans-serif;}
      .bg{position:absolute;inset:0;width:100%;height:100%;object-fit:fill;pointer-events:none;}
      .mask{position:absolute;inset:0;background:rgba(0,0,0,.42);pointer-events:none;}
      .sel{position:absolute;border:1.5px solid #1d9bf0;box-shadow:0 0 0 100000px rgba(0,0,0,.42);box-sizing:border-box;display:none;pointer-events:none;}
      .size{position:absolute;left:0;top:-26px;background:rgba(15,20,25,.82);color:#fff;font-size:12px;line-height:18px;padding:2px 7px;border-radius:5px;white-space:nowrap;pointer-events:none;}
      .size.inside{top:6px;left:6px;}
      .hint{position:absolute;left:50%;top:24px;transform:translateX(-50%);background:rgba(15,20,25,.82);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);color:#f7f9f9;font-size:13px;padding:7px 14px;border-radius:999px;border:1px solid rgba(255,255,255,.1);pointer-events:none;white-space:nowrap;}
      .toast{position:fixed;left:50%;bottom:36px;transform:translateX(-50%);background:rgba(39,44,48,.94);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);color:#f7f9f9;font-size:14px;font-weight:500;padding:11px 18px;border-radius:12px;border:1px solid rgba(255,255,255,.08);box-shadow:0 8px 24px rgba(0,0,0,.32);display:none;pointer-events:none;white-space:nowrap;}
      .toast.error{background:rgba(244,33,46,.92);}
    `;
    shadow.appendChild(style);

    const wrap = doc.createElement("div");
    wrap.className = "wrap";
    const bg = doc.createElement("img");
    bg.className = "bg";
    bg.alt = "";
    bg.src = dataUrl;
    const mask = doc.createElement("div");
    mask.className = "mask";
    const selBox = doc.createElement("div");
    selBox.className = "sel";
    const size = doc.createElement("div");
    size.className = "size";
    selBox.appendChild(size);
    const hint = doc.createElement("div");
    hint.className = "hint";
    hint.textContent = st("hint");
    const toast = doc.createElement("div");
    toast.className = "toast";

    wrap.append(bg, mask, selBox, hint, toast);
    shadow.appendChild(wrap);
    (doc.documentElement || doc.body).appendChild(host);

    const state = { mode: "idle", startX: 0, startY: 0, sel: null, busy: false };

    function close() {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("mouseup", finish, true);
      host.remove();
      if (active && active.host === host) active = null;
    }

    function drawSelection() {
      const s = state.sel;
      if (!s) return;
      selBox.style.display = "block";
      selBox.style.left = `${s.x}px`;
      selBox.style.top = `${s.y}px`;
      selBox.style.width = `${s.w}px`;
      selBox.style.height = `${s.h}px`;
      mask.style.display = "none";
      const r = cropRect(s, bg.naturalWidth || window.innerWidth, bg.naturalHeight || window.innerHeight, window.innerWidth, window.innerHeight);
      size.textContent = `${r.w} × ${r.h}`;
      size.classList.toggle("inside", s.y < 28);
    }

    function reset() {
      state.mode = "idle";
      state.sel = null;
      selBox.style.display = "none";
      mask.style.display = "block";
      hint.style.display = "block";
    }

    async function cropBlob(sel) {
      if (!bg.complete || !bg.naturalWidth) {
        await new Promise((resolve) => {
          bg.onload = resolve;
          bg.onerror = resolve;
        });
      }
      if (!bg.naturalWidth || !bg.naturalHeight) return null;
      const r = cropRect(sel, bg.naturalWidth, bg.naturalHeight, window.innerWidth, window.innerHeight);
      const canvas = doc.createElement("canvas");
      canvas.width = r.w;
      canvas.height = r.h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(bg, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
      return await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    }

    function showToast(text, isError) {
      toast.textContent = text;
      toast.classList.toggle("error", !!isError);
      toast.style.display = "block";
    }

    // 松手即自动保存 PNG 并写入剪贴板（无多余按钮，即截即用）。
    async function captureNow(sel) {
      if (state.busy) return;
      state.busy = true;
      state.mode = "saving";
      hint.style.display = "none";
      selBox.style.display = "none";
      mask.style.display = "none";
      bg.style.display = "none";
      wrap.style.cursor = "default";
      wrap.style.pointerEvents = "none";

      const blobPromise = cropBlob(sel).then((b) => {
        if (!b) throw new Error("crop");
        return b;
      });
      blobPromise.catch(() => {});

      // 在 mouseup 同一事件周期内立刻启动剪贴板写入，保持浏览器用户手势授权。
      let copyTask = Promise.resolve(false);
      if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.write === "function" && typeof ClipboardItem !== "undefined") {
        try {
          copyTask = navigator.clipboard
            .write([new ClipboardItem({ "image/png": blobPromise })])
            .then(() => true)
            .catch(() => false);
        } catch {
          copyTask = Promise.resolve(false);
        }
      }

      const saveTask = (async () => {
        try {
          const blob = await blobPromise;
          const dataUrlOut = await new Promise((resolve, reject) => {
            const fr = new FileReader();
            fr.onload = () => resolve(fr.result);
            fr.onerror = reject;
            fr.readAsDataURL(blob);
          });
          const res = await chrome.runtime.sendMessage({ type: "xvd-download-screenshot", dataUrl: dataUrlOut, uiLang: shotLang });
          return !!(res && res.ok);
        } catch {
          return false;
        }
      })();

      const [copied, saved] = await Promise.all([copyTask, saveTask]);
      if (saved && copied) {
        showToast(st("savedBoth"), false);
      } else if (saved) {
        showToast(st("savedOnly"), false);
      } else if (copied) {
        showToast(st("copiedOnly"), false);
      } else {
        showToast(st("saveFail"), true);
      }
      setTimeout(close, saved || copied ? 900 : 1500);
    }

    wrap.addEventListener("mousedown", (e) => {
      if (state.busy) return;
      if (e.button === 2) {
        e.preventDefault();
        close();
        return;
      }
      if (e.button !== 0) return;
      e.preventDefault();
      state.mode = "dragging";
      state.startX = e.clientX;
      state.startY = e.clientY;
      state.sel = null;
      hint.style.display = "none";
    });

    wrap.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (!state.busy) close();
    });

    wrap.addEventListener("mousemove", (e) => {
      if (state.mode !== "dragging") return;
      state.sel = normalizeSelection(state.startX, state.startY, e.clientX, e.clientY, window.innerWidth, window.innerHeight);
      drawSelection();
    });

    const finish = () => {
      if (state.mode !== "dragging") return;
      const sel = state.sel;
      if (!sel || sel.w < MIN_SIZE || sel.h < MIN_SIZE) {
        reset();
        return;
      }
      void captureNow(sel);
    };
    wrap.addEventListener("mouseup", finish);
    window.addEventListener("mouseup", finish, true);

    function onKey(e) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    }
    window.addEventListener("keydown", onKey, true);

    active = { host, close, show };
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.type !== "xvd-screenshot-show" || typeof message.dataUrl !== "string") return;
    const langPromise = message.uiLang === "en" || message.uiLang === "zh" ? Promise.resolve(message.uiLang) : loadShotLang();
    langPromise.then((lang) => {
      try {
        show(message.dataUrl, lang);
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ ok: false, message: String(error) });
      }
    });
    return true;
  });
})();
