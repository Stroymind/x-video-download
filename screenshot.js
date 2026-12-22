// 框选截图：后台脚本截取当前可见标签页后注入这个脚本，显示类似微信的框选画面。
// 可拖动选取范围，放开后可「复制」（Enter）、「下载」或「×」取消（Esc）；直接重新拖动即可重选。

(function xvdScreenshot() {
  if (globalThis.__XVD_SHOT_LOADED) return;
  globalThis.__XVD_SHOT_LOADED = true;

  const MIN_SIZE = 3;

  // v1.4.2：界面语言（chrome.storage.sync 的 uiLang，默认 zh）。
  const SHOT_STRINGS = {
    zh: { hint: "拖动鼠标框选范围 · Esc 取消", copy: "复制", download: "下载", cancel: "取消", copied: "已复制截图", copyFail: "无法复制截图，请改用「下载」", downloadStarted: "已开始下载截图", downloadFail: "下载失败" },
    en: { hint: "Drag to select an area · Esc to cancel", copy: "Copy", download: "Download", cancel: "Cancel", copied: "Screenshot copied", copyFail: "Couldn't copy screenshot, try \"Download\" instead", downloadStarted: "Screenshot download started", downloadFail: "Download failed" },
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
      .mask{position:absolute;inset:0;background:rgba(0,0,0,.45);pointer-events:none;}
      .sel{position:absolute;border:1.5px solid #1d9bf0;box-shadow:0 0 0 100000px rgba(0,0,0,.45);box-sizing:border-box;display:none;cursor:move;}
      .size{position:absolute;left:0;top:-26px;background:rgba(0,0,0,.75);color:#fff;font-size:12px;line-height:18px;padding:2px 6px;border-radius:4px;white-space:nowrap;pointer-events:none;}
      .size.inside{top:4px;left:4px;}
      .hint{position:absolute;left:50%;top:24px;transform:translateX(-50%);background:rgba(0,0,0,.72);color:#fff;font-size:13px;padding:6px 12px;border-radius:6px;pointer-events:none;}
      .bar{position:absolute;display:none;gap:4px;background:#fff;border-radius:6px;box-shadow:0 4px 16px rgba(0,0,0,.28);padding:4px;z-index:2;}
      .bar button{all:unset;cursor:pointer;font-size:13px;line-height:20px;padding:4px 10px;border-radius:4px;color:#0f1419;}
      .bar button:hover{background:#e8f5fd;}
      .bar button.primary{background:#1d9bf0;color:#fff;}
      .bar button.primary:hover{background:#1a8cd8;}
      .toast{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);background:rgba(0,0,0,.78);color:#fff;font-size:14px;padding:10px 16px;border-radius:8px;display:none;}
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
    const bar = doc.createElement("div");
    bar.className = "bar";
    const toast = doc.createElement("div");
    toast.className = "toast";
    const mkBtn = (label, cls, fn) => {
      const b = doc.createElement("button");
      b.type = "button";
      b.textContent = label;
      if (cls) b.className = cls;
      b.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        fn();
      });
      bar.appendChild(b);
      return b;
    };
    wrap.append(bg, mask, selBox, hint, bar, toast);
    shadow.appendChild(wrap);
    (doc.documentElement || doc.body).appendChild(host);

    const state = { mode: "idle", startX: 0, startY: 0, sel: null, moveFrom: null };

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

    function placeBar() {
      const s = state.sel;
      bar.style.display = "flex";
      const bw = bar.offsetWidth || 220;
      const bh = bar.offsetHeight || 34;
      let left = s.x + s.w - bw;
      let top = s.y + s.h + 6;
      if (top + bh > window.innerHeight - 4) top = s.y - bh - 6;
      if (top < 4) top = Math.max(4, s.y + s.h - bh - 6);
      left = Math.max(4, Math.min(left, window.innerWidth - bw - 4));
      bar.style.left = `${left}px`;
      bar.style.top = `${top}px`;
    }

    function reset() {
      state.mode = "idle";
      state.sel = null;
      selBox.style.display = "none";
      bar.style.display = "none";
      mask.style.display = "block";
      hint.style.display = "block";
    }

    async function cropBlob() {
      if (!bg.complete || !bg.naturalWidth) {
        await new Promise((resolve) => {
          bg.onload = resolve;
          bg.onerror = resolve;
        });
      }
      if (!bg.naturalWidth || !bg.naturalHeight) return null;
      const r = cropRect(state.sel, bg.naturalWidth, bg.naturalHeight, window.innerWidth, window.innerHeight);
      const canvas = doc.createElement("canvas");
      canvas.width = r.w;
      canvas.height = r.h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(bg, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
      return await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    }

    function showToast(text) {
      toast.textContent = text;
      toast.style.display = "block";
    }

    async function copy() {
      if (!state.sel || state.mode !== "selected") return;
      try {
        const blobPromise = cropBlob().then((b) => {
          if (!b) throw new Error("crop");
          return b;
        });
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blobPromise })]);
        bar.style.display = "none";
        showToast(st("copied"));
        setTimeout(close, 700);
      } catch {
        showToast(st("copyFail"));
        setTimeout(() => (toast.style.display = "none"), 1500);
      }
    }

    async function download() {
      if (!state.sel || state.mode !== "selected") return;
      try {
        const blob = await cropBlob();
        if (!blob) throw new Error("crop");
        const dataUrlOut = await new Promise((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => resolve(fr.result);
          fr.onerror = reject;
          fr.readAsDataURL(blob);
        });
        const res = await chrome.runtime.sendMessage({ type: "xvd-download-screenshot", dataUrl: dataUrlOut, uiLang: shotLang });
        if (!res || !res.ok) throw new Error("download");
        bar.style.display = "none";
        showToast(st("downloadStarted"));
        setTimeout(close, 700);
      } catch {
        showToast(st("downloadFail"));
        setTimeout(() => (toast.style.display = "none"), 1500);
      }
    }

    mkBtn(st("copy"), "primary", () => void copy());
    mkBtn(st("download"), "", () => void download());
    const cancelBtn = mkBtn("×", "", close);
    cancelBtn.setAttribute("aria-label", st("cancel"));
    cancelBtn.title = st("cancel");

    wrap.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      if (e.target.closest && e.target.closest(".bar")) return;
      e.preventDefault();
      if (state.mode === "selected" && state.sel) {
        const s = state.sel;
        if (e.clientX >= s.x && e.clientX <= s.x + s.w && e.clientY >= s.y && e.clientY <= s.y + s.h) {
          state.mode = "moving";
          state.moveFrom = { x: e.clientX, y: e.clientY, sel: { ...s } };
          bar.style.display = "none";
          return;
        }
      }
      state.mode = "dragging";
      state.startX = e.clientX;
      state.startY = e.clientY;
      state.sel = null;
      bar.style.display = "none";
      hint.style.display = "none";
    });

    wrap.addEventListener("mousemove", (e) => {
      if (state.mode === "dragging") {
        state.sel = normalizeSelection(state.startX, state.startY, e.clientX, e.clientY, window.innerWidth, window.innerHeight);
        drawSelection();
      } else if (state.mode === "moving" && state.moveFrom) {
        const m = state.moveFrom;
        const dx = e.clientX - m.x;
        const dy = e.clientY - m.y;
        const x = Math.max(0, Math.min(m.sel.x + dx, window.innerWidth - m.sel.w));
        const y = Math.max(0, Math.min(m.sel.y + dy, window.innerHeight - m.sel.h));
        state.sel = { x, y, w: m.sel.w, h: m.sel.h };
        drawSelection();
      }
    });

    const finish = () => {
      if (state.mode === "dragging") {
        if (!state.sel || state.sel.w < MIN_SIZE || state.sel.h < MIN_SIZE) {
          reset();
          return;
        }
        state.mode = "selected";
        placeBar();
      } else if (state.mode === "moving") {
        state.mode = "selected";
        placeBar();
      }
    };
    wrap.addEventListener("mouseup", finish);
    window.addEventListener("mouseup", finish, true);

    function onKey(e) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
      } else if (e.key === "Enter" && state.mode === "selected") {
        e.preventDefault();
        e.stopPropagation();
        void copy();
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
