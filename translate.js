// 中英對照翻譯：在 X 的英文貼文下方顯示中文譯文，原文保持不動。
// 只翻譯捲動到畫面附近的貼文，同時最多 3 個翻譯請求。

(function xvdTranslate() {
  const DEFAULTS = { autoTranslate: true, targetLang: "zh-CN" };
  const MAX_INFLIGHT = 3;
  const TEXT_SELECTOR =
    "[data-testid='tweetText'], article div[dir='auto'].whitespace-pre-wrap, article div[dir='auto'][lang]";

  function runtimeOf() {
    try {
      if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id && chrome.runtime.sendMessage) return chrome.runtime;
    } catch {
      /* 一般網頁沒有 chrome.runtime */
    }
    return globalThis.__XVD_TEST || null;
  }

  function storageArea() {
    try {
      if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) return chrome.storage.local;
    } catch {
      /* ignore */
    }
    return null;
  }

  // 判斷是否值得翻譯：去掉網址、@帳號、#話題、表情、數字和標點後，
  // 至少要有 4 個拉丁字母，而且中文字不能佔（中文 + 拉丁字母）的 20% 以上。
  function shouldTranslateText(text) {
    let s = String(text || "");
    s = s.replace(/https?:\/\/\S+/gi, " ").replace(/\b(?:www\.)\S+/gi, " ").replace(/\bpic\.(?:x|twitter)\.com\/\S+/gi, " ");
    s = s.replace(/[@＠][\w_]+/g, " ").replace(/[#＃][\p{L}\p{N}_]+/gu, " ");
    s = s.replace(/[\p{Extended_Pictographic}\p{Emoji_Presentation}\u200d\ufe0f]/gu, " ");
    const latin = (s.match(/[A-Za-z\u00c0-\u024f]/g) || []).length;
    const han = (s.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) || []).length;
    const kana = (s.match(/[\u3040-\u30ff]/g) || []).length;
    const hangul = (s.match(/[\uac00-\ud7af]/g) || []).length;
    if (latin < 4) return false;
    if (han + latin > 0 && han / (han + latin) >= 0.2) return false;
    if (kana >= 2 || hangul >= 2) return false;
    return true;
  }

  // 取出貼文文字，保留換行。
  function textOf(el) {
    let out = "";
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 3) out += child.nodeValue;
        else if (child.nodeType === 1) {
          if (child.classList && child.classList.contains("xvdt-root")) continue;
          if (child.tagName === "BR") out += "\n";
          else if (child.tagName === "IMG") out += child.getAttribute("alt") || "";
          else walk(child);
        }
      }
    };
    walk(el);
    return out.replace(/\u00a0/g, " ").trim();
  }

  function isTweetText(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.closest(".xvdt-root")) return false;
    if (el.matches("[data-testid='tweetText']")) return true;
    if (!el.closest("article")) return false;
    if (!el.matches("div[dir='auto']")) return false;
    const cls = typeof el.className === "string" ? el.className : "";
    if (!/\bwhitespace-pre-wrap\b/.test(cls)) return false;
    // 名稱、帳號等不是內文。
    if (el.closest("[data-testid='User-Name'], [data-testid='UserName']")) return false;
    return true;
  }

  function boot(doc, runtime) {
    const win = doc.defaultView;
    const settings = { ...DEFAULTS };
    const states = new WeakMap(); // textEl -> state
    const known = new Set(); // textEl
    const queue = [];
    let inflight = 0;
    const memory = new Map(); // lang\0text -> translated

    const io =
      win && typeof win.IntersectionObserver === "function"
        ? new win.IntersectionObserver(
            (entries) => {
              for (const entry of entries) {
                const st = states.get(entry.target);
                if (!st) continue;
                st.visible = entry.isIntersecting;
                if (entry.isIntersecting) maybeTranslate(st);
              }
            },
            { rootMargin: "300px 0px 300px 0px", threshold: 0 }
          )
        : null;

    function markNoTranslate(el) {
      el.classList.add("notranslate");
      el.setAttribute("translate", "no");
    }

    function ensureUI(textEl) {
      let st = states.get(textEl);
      if (st) {
        if (!st.root.isConnected) placeRoot(textEl, st.root);
        return st;
      }
      const root = doc.createElement("div");
      root.className = "xvdt-root";
      markNoTranslate(root);
      const body = doc.createElement("div");
      body.className = "xvdt-text";
      body.setAttribute("dir", "auto");
      const toggle = doc.createElement("button");
      toggle.type = "button";
      toggle.className = "xvdt-toggle";
      root.append(body, toggle);
      st = { textEl, root, body, toggle, visible: !io, status: "idle", translated: null, lang: null, hidden: false, source: "" };
      states.set(textEl, st);
      known.add(textEl);

      const stop = (e) => {
        e.preventDefault();
        e.stopPropagation();
      };
      for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) toggle.addEventListener(type, (e) => e.stopPropagation());
      toggle.addEventListener("click", (e) => {
        stop(e);
        onToggle(st);
      });
      root.addEventListener("click", (e) => e.stopPropagation());

      placeRoot(textEl, root);
      applyTheme(root, textEl);
      if (io) io.observe(textEl);
      return st;
    }

    function placeRoot(textEl, root) {
      // 放在原文正下方；若原文外層是只包住原文的容器，就放在該容器之後，避免破壞排版。
      let anchor = textEl;
      const parent = textEl.parentElement;
      if (parent && parent.children.length === 1 && !parent.matches("article")) anchor = parent;
      if (anchor.nextSibling !== root) anchor.after(root);
    }

    function applyTheme(root, textEl) {
      if (!win) return;
      try {
        const cs = win.getComputedStyle(textEl);
        if (cs.fontSize) root.style.fontSize = cs.fontSize;
        if (cs.lineHeight && cs.lineHeight !== "normal") root.style.lineHeight = cs.lineHeight;
        if (cs.fontFamily) root.style.fontFamily = cs.fontFamily;
        const m = (cs.color || "").match(/rgba?\(([^)]+)\)/);
        if (m) {
          const p = m[1].split(",").map((v) => parseFloat(v));
          const lum = (0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2]) / 255;
          root.classList.toggle("xvdt-dark", lum > 0.5);
        }
      } catch {
        /* 使用 CSS 後備值 */
      }
    }

    function render(st) {
      const { root, body, toggle } = st;
      root.classList.remove("xvdt-link-only", "xvdt-error");
      if (st.status === "skip" || st.status === "idle-none") {
        root.hidden = true;
        return;
      }
      if (st.status === "manual") {
        root.hidden = false;
        root.classList.add("xvdt-link-only");
        body.textContent = "";
        body.hidden = true;
        toggle.hidden = false;
        toggle.textContent = "翻譯（中英對照）";
        return;
      }
      if (st.status === "loading") {
        root.hidden = false;
        body.hidden = false;
        body.textContent = "翻譯中…";
        toggle.hidden = true;
        return;
      }
      if (st.status === "error") {
        root.hidden = false;
        root.classList.add("xvdt-error");
        body.hidden = false;
        body.textContent = st.error || "翻譯失敗";
        toggle.hidden = false;
        toggle.textContent = "重試";
        return;
      }
      if (st.status === "done") {
        root.hidden = false;
        if (st.hidden) {
          body.hidden = true;
          body.textContent = "";
          toggle.hidden = false;
          toggle.textContent = "顯示譯文";
        } else {
          body.hidden = false;
          body.textContent = st.translated || "";
          toggle.hidden = false;
          toggle.textContent = "收起譯文";
        }
        return;
      }
      root.hidden = true;
    }

    function onToggle(st) {
      if (st.status === "manual" || st.status === "error") {
        st.requested = true;
        enqueue(st);
        return;
      }
      if (st.status === "done") {
        st.hidden = !st.hidden;
        render(st);
      }
    }

    function maybeTranslate(st) {
      if (!st.textEl.isConnected) return;
      const text = textOf(st.textEl);
      if (st.source && st.source !== text) {
        // 原文變了（例如 X 自己的翻譯按鈕），重新判斷。
        st.status = "idle";
        st.translated = null;
      }
      st.source = text;
      if (st.status === "done" || st.status === "loading" || st.status === "queued") {
        render(st);
        return;
      }
      if (!shouldTranslateText(text)) {
        st.status = "skip";
        render(st);
        return;
      }
      if (!settings.autoTranslate && !st.requested) {
        st.status = "manual";
        render(st);
        return;
      }
      if (io && !st.visible && !st.requested) {
        st.status = "idle";
        root_hide(st);
        return;
      }
      enqueue(st);
    }

    function root_hide(st) {
      st.root.hidden = true;
    }

    function enqueue(st) {
      if (st.status === "queued" || st.status === "loading") return;
      st.status = "queued";
      queue.push(st);
      pump();
    }

    function pump() {
      while (inflight < MAX_INFLIGHT && queue.length) {
        const st = queue.shift();
        if (!st.textEl.isConnected) continue;
        void run(st);
      }
    }

    async function run(st) {
      const text = textOf(st.textEl);
      const lang = settings.targetLang;
      st.status = "loading";
      st.source = text;
      render(st);
      inflight++;
      let result;
      const key = lang + "\u0000" + text;
      if (memory.has(key)) {
        result = { ok: true, translatedText: memory.get(key) };
      } else {
        try {
          result = await runtime.sendMessage({ type: "xvd-translate", text, targetLang: lang });
        } catch {
          result = { ok: false, message: "擴充功能已更新，請重新整理頁面" };
        }
      }
      inflight--;
      if (settings.targetLang !== lang) {
        st.status = "idle";
        maybeTranslate(st);
      } else if (result && result.ok && typeof result.translatedText === "string") {
        memory.set(key, result.translatedText);
        st.translated = result.translatedText.trim();
        st.lang = lang;
        st.status = "done";
        render(st);
      } else {
        st.status = "error";
        st.error = (result && result.message) || "翻譯失敗";
        render(st);
      }
      pump();
    }

    function candidates(rootNode) {
      const out = [];
      if (rootNode.nodeType === 1 && isTweetText(rootNode)) out.push(rootNode);
      if (rootNode.querySelectorAll) {
        for (const el of rootNode.querySelectorAll(TEXT_SELECTOR)) if (isTweetText(el)) out.push(el);
      }
      return out;
    }

    function processAll(rootNode) {
      for (const el of candidates(rootNode || doc)) {
        const st = ensureUI(el);
        if (!io) st.visible = true;
        maybeTranslate(st);
      }
      // 清掉已被移除的節點。
      for (const el of known) {
        if (!el.isConnected) {
          const st = states.get(el);
          if (st && st.root.isConnected) st.root.remove();
          if (io) io.unobserve(el);
          known.delete(el);
        } else {
          const st = states.get(el);
          if (st && !st.root.isConnected) placeRoot(el, st.root);
        }
      }
    }

    function refreshAll() {
      for (const el of known) {
        const st = states.get(el);
        if (!st || !el.isConnected) continue;
        if (st.status === "done" && st.lang !== settings.targetLang) {
          st.status = "idle";
          st.translated = null;
        }
        if (!settings.autoTranslate && st.status === "idle") {
          /* maybeTranslate 會決定 */
        }
        if (settings.autoTranslate) st.requested = st.requested || false;
        maybeTranslate(st);
      }
      processAll(doc);
    }

    let timer = 0;
    function schedule() {
      if (!win) return;
      win.clearTimeout(timer);
      timer = win.setTimeout(() => {
        try {
          processAll(doc);
        } catch (error) {
          if (globalThis.__XVD_TEST) (globalThis.__XVD_ERRORS || (globalThis.__XVD_ERRORS = [])).push(String(error && error.stack));
        }
      }, 120);
    }

    const mo = new win.MutationObserver((records) => {
      for (const r of records) {
        if (r.target && r.target.closest && r.target.closest(".xvdt-root, .xvd-root")) continue;
        schedule();
        return;
      }
    });
    mo.observe(doc.documentElement || doc, { childList: true, subtree: true, characterData: true });

    function applySettings(next) {
      let changed = false;
      if (typeof next.autoTranslate === "boolean" && next.autoTranslate !== settings.autoTranslate) {
        settings.autoTranslate = next.autoTranslate;
        changed = true;
      }
      const lang = next.targetLang === "zh-TW" ? "zh-TW" : next.targetLang === "zh-CN" ? "zh-CN" : null;
      if (lang && lang !== settings.targetLang) {
        settings.targetLang = lang;
        changed = true;
      }
      if (changed) refreshAll();
    }

    const area = storageArea();
    if (area) {
      Promise.resolve(area.get(DEFAULTS))
        .then((saved) => {
          if (saved) applySettings(saved);
          processAll(doc);
        })
        .catch(() => processAll(doc));
      try {
        chrome.storage.onChanged.addListener((changes, areaName) => {
          if (areaName && areaName !== "local") return;
          const next = {};
          if (changes.autoTranslate) next.autoTranslate = changes.autoTranslate.newValue;
          if (changes.targetLang) next.targetLang = changes.targetLang.newValue;
          applySettings(next);
        });
      } catch {
        /* ignore */
      }
    }
    try {
      runtime.onMessage?.addListener((message) => {
        if (message && message.type === "xvd-settings" && message.settings) applySettings(message.settings);
      });
    } catch {
      /* ignore */
    }

    processAll(doc);
    return { processAll, settings, shouldTranslateText, refreshAll };
  }

  function start() {
    const runtime = runtimeOf();
    if (!runtime || typeof runtime.sendMessage !== "function") return null;
    if (globalThis.__XVDT_DOC === document && globalThis.__XVDT_STARTED) return globalThis.__XVDT_STARTED;
    globalThis.__XVDT_DOC = document;
    globalThis.__XVDT_STARTED = boot(document, runtime);
    return globalThis.__XVDT_STARTED;
  }

  globalThis.__XVDT_API = { shouldTranslateText, textOf };
  start();
})();
