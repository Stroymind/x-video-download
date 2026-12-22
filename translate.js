// 中英对照翻译：在 X 的英文推文下方显示中文译文，原文保持不动。
// v1.4.5：改为增量监听 + 可见推文微批处理（一次请求翻译多条）+ 会话级持久化缓存，响应速度提升数倍。

(function xvdTranslate() {
  const DEFAULTS = { autoTranslate: true, targetLang: "zh-CN" };
  const MAX_BATCH_INFLIGHT = 2;
  const BATCH_SIZE = 20;
  const BATCH_WAIT_MS = 40;
  const SESSION_CACHE_KEY = "xvdtMemV1";
  const SESSION_CACHE_MAX = 300;
  const TEXT_SELECTOR =
    "[data-testid='tweetText'], article div[dir='auto'].whitespace-pre-wrap, article div[dir='auto'][lang]";

  function runtimeOf() {
    try {
      if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id && chrome.runtime.sendMessage) return chrome.runtime;
    } catch {
      /* 一般网页没有 chrome.runtime */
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

  function sessionArea() {
    try {
      if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.session) return chrome.storage.session;
    } catch {
      /* ignore */
    }
    return null;
  }

  function normalizeLang(lang) {
    return lang === "zh-TW" || lang === "en" ? lang : "zh-CN";
  }

  function normalizeUiLang(lang) {
    return lang === "en" ? "en" : "zh";
  }

  const UI_STRINGS = {
    zh: { manual: "翻译（中英对照）", hide: "收起译文", show: "显示译文", loading: "翻译中…", error: "翻译失败", retry: "重试", updated: "扩展程序已更新，请刷新页面" },
    en: { manual: "Translate", hide: "Hide translation", show: "Show translation", loading: "Translating…", error: "Translation failed", retry: "Retry", updated: "Extension updated, please refresh the page" },
  };

  // 判断是否值得翻译：去掉网址、@账号、#话题、表情、数字和标点后，
  // 至少要有 4 个拉丁字母，而且中文字不能占（中文 + 拉丁字母）的 20% 以上。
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

  const EN_STOPWORDS = new Set(
    ("the a an and or but if of to in on at for with from by as is are was were be been being this that these those it its it's i you he she we they my your our their me him her us them not no do does did have has had can could will would should may might just than then so there here what when where who which why how all any some more most other into about over after before also only very new up out get got make made like one two time people")
      .split(" ")
  );

  // 译文语言为 English 时：跳过本来就是英文的推文，翻译中文、日文、韩文、其他文字或非英文拉丁语系的推文。
  function shouldTranslateToEnglish(text, langHint) {
    const hint = String(langHint || "").toLowerCase();
    if (/^en(-|$)/.test(hint)) return false;
    let s = String(text || "");
    s = s.replace(/https?:\/\/\S+/gi, " ").replace(/\b(?:www\.)\S+/gi, " ").replace(/\bpic\.(?:x|twitter)\.com\/\S+/gi, " ");
    s = s.replace(/[@＠][\w_]+/g, " ").replace(/[#＃][\p{L}\p{N}_]+/gu, " ");
    s = s.replace(/[\p{Extended_Pictographic}\p{Emoji_Presentation}\u200d\ufe0f]/gu, " ");
    const han = (s.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) || []).length;
    const kana = (s.match(/[\u3040-\u30ff]/g) || []).length;
    const hangul = (s.match(/[\uac00-\ud7af]/g) || []).length;
    const latin = (s.match(/[A-Za-z\u00c0-\u024f]/g) || []).length;
    const letters = (s.match(/\p{L}/gu) || []).length;
    const other = letters - han - kana - hangul - latin;
    if (han + kana + hangul >= 2) return true;
    if (other >= 2) return true;
    if (hint && hint !== "und" && hint !== "qme" && hint !== "zxx" && hint !== "qam" && hint !== "art") return latin + han >= 2;
    if (latin < 2) return false;
    if (/[\u00c0-\u024f]/.test(s)) return true;
    const words = s.toLowerCase().match(/[a-z]+(?:'[a-z]+)?/g) || [];
    if (!words.length) return false;
    const hits = words.filter((w) => EN_STOPWORDS.has(w)).length;
    if (hits >= 2 || (hits >= 1 && hits / words.length >= 0.15)) return false;
    return true;
  }

  function shouldTranslateFor(text, targetLang, langHint) {
    return normalizeLang(targetLang) === "en" ? shouldTranslateToEnglish(text, langHint) : shouldTranslateText(text);
  }

  // 取出推文文字，保留换行。
  function textOf(el) {
    if (!el) return "";
    let out = "";
    const walk = (node) => {
      if (!node || !node.childNodes) return;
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
    // 名称、账号等不是正文。
    if (el.closest("[data-testid='User-Name'], [data-testid='UserName']")) return false;
    return true;
  }

  function boot(doc, runtime) {
    const win = doc.defaultView;
    const INSTANCE_ID = String(Date.now()) + "_" + Math.random().toString(36).slice(2, 8);
    try {
      if (doc.documentElement && doc.documentElement.dataset) doc.documentElement.dataset.xvdtActive = INSTANCE_ID;
      for (const old of doc.querySelectorAll(".xvdt-root")) old.remove();
    } catch {
      /* ignore */
    }
    const settings = { ...DEFAULTS };
    let settingsReady = false;
    let uiLang = "zh";
    function ui(key) {
      return (UI_STRINGS[uiLang] || UI_STRINGS.zh)[key];
    }
    function applyUiLang(lang) {
      const next = normalizeUiLang(lang);
      if (next === uiLang) return;
      uiLang = next;
      for (const el of known) {
        const st = states.get(el);
        if (st) render(st);
      }
    }
    const states = new WeakMap(); // textEl -> state
    const known = new Set(); // textEl
    const queue = [];
    let inflightBatches = 0;
    let batchTimer = 0;
    let torn = false;
    const memory = new Map(); // lang\0text -> translated
    let cacheSaveTimer = 0;

    function aliveRuntime() {
      if (doc.documentElement && doc.documentElement.dataset && doc.documentElement.dataset.xvdtActive && doc.documentElement.dataset.xvdtActive !== INSTANCE_ID) {
        return false;
      }
      if (globalThis.__XVD_TEST) return true;
      try {
        return !!(chrome && chrome.runtime && chrome.runtime.id);
      } catch {
        return false;
      }
    }

    function persistMemorySoon() {
      const sArea = sessionArea();
      if (!sArea || !win) return;
      if (cacheSaveTimer) return;
      cacheSaveTimer = win.setTimeout(() => {
        cacheSaveTimer = 0;
        if (torn) return;
        try {
          const entries = [...memory.entries()].slice(-SESSION_CACHE_MAX);
          sArea.set({ [SESSION_CACHE_KEY]: entries }).catch(() => {});
        } catch {
          /* ignore */
        }
      }, 600);
    }

    function loadSessionCache() {
      const sArea = sessionArea();
      if (!sArea) return;
      Promise.resolve(sArea.get(SESSION_CACHE_KEY))
        .then((o) => {
          const entries = o && o[SESSION_CACHE_KEY];
          if (!Array.isArray(entries)) return;
          for (const pair of entries) {
            if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string" && !memory.has(pair[0])) {
              memory.set(pair[0], pair[1]);
            }
          }
        })
        .catch(() => {});
    }
    loadSessionCache();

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
      if (!textEl) return;
      // 放在原文正下方；若原文外层是只包住原文的容器，就放在该容器之后，避免破坏排版。
      let anchor = textEl;
      const parent = textEl.parentElement;
      if (parent && parent.children && parent.children.length === 1 && !parent.matches("article") && parent.parentElement) anchor = parent;
      // 清除紧邻 anchor 后方的旧实例或重复译文节点
      let sib = anchor.nextElementSibling;
      while (sib && sib.classList && sib.classList.contains("xvdt-root")) {
        const next = sib.nextElementSibling;
        if (sib !== root) sib.remove();
        sib = next;
      }
      try {
        if (typeof anchor.after === "function" && anchor.nextSibling !== root) anchor.after(root);
      } catch {
        /* ignore detached anchor */
      }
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
        /* 使用 CSS 备用值 */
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
        toggle.textContent = ui("manual");
        return;
      }
      if (st.status === "loading") {
        root.hidden = false;
        body.hidden = false;
        body.textContent = ui("loading");
        toggle.hidden = true;
        return;
      }
      if (st.status === "error") {
        root.hidden = false;
        root.classList.add("xvdt-error");
        body.hidden = false;
        body.textContent = st.error || ui("error");
        toggle.hidden = false;
        toggle.textContent = ui("retry");
        return;
      }
      if (st.status === "done") {
        root.hidden = false;
        if (st.hidden) {
          body.hidden = true;
          body.textContent = "";
          toggle.hidden = false;
          toggle.textContent = ui("show");
        } else {
          body.hidden = false;
          body.textContent = st.translated || "";
          toggle.hidden = false;
          toggle.textContent = ui("hide");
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
        // 原文变了（例如 X 自己的翻译按钮），重新判断。
        st.status = "idle";
        st.translated = null;
      }
      st.source = text;
      if (st.status === "done" || st.status === "loading" || st.status === "queued") {
        render(st);
        return;
      }
      if (!shouldTranslateFor(text, settings.targetLang, st.textEl.getAttribute("lang"))) {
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
      if (torn || st.status === "queued" || st.status === "loading") return;
      const text = textOf(st.textEl);
      const lang = settings.targetLang;
      const key = lang + "\u0000" + text;
      if (memory.has(key)) {
        st.source = text;
        st.translated = memory.get(key).trim();
        st.lang = lang;
        st.status = "done";
        render(st);
        return;
      }
      st.status = "queued";
      st.source = text;
      queue.push(st);
      if (queue.length >= BATCH_SIZE) {
        if (win && batchTimer) {
          win.clearTimeout(batchTimer);
          batchTimer = 0;
        }
        pump();
      } else if (win && !batchTimer) {
        batchTimer = win.setTimeout(() => {
          batchTimer = 0;
          pump();
        }, BATCH_WAIT_MS);
      } else if (!win) {
        pump();
      }
    }

    function pump() {
      if (torn) return;
      while (inflightBatches < MAX_BATCH_INFLIGHT && queue.length) {
        const batch = [];
        while (batch.length < BATCH_SIZE && queue.length) {
          const st = queue.shift();
          if (!st || !st.textEl.isConnected) continue;
          const text = textOf(st.textEl);
          const lang = settings.targetLang;
          if (!shouldTranslateFor(text, lang, st.textEl.getAttribute("lang"))) {
            st.status = "skip";
            render(st);
            continue;
          }
          const key = lang + "\u0000" + text;
          if (memory.has(key)) {
            st.source = text;
            st.translated = memory.get(key).trim();
            st.lang = lang;
            st.status = "done";
            render(st);
            continue;
          }
          st.status = "loading";
          st.source = text;
          render(st);
          batch.push({ st, text, key });
        }
        if (batch.length) void runBatch(batch, settings.targetLang);
      }
    }

    async function runBatch(batch, lang) {
      if (!aliveRuntime()) {
        teardown();
        return;
      }
      inflightBatches++;
      // 同一批次内相同文字去重，减少发送字符量
      const uniqueTexts = [];
      const textIndex = new Map();
      for (const item of batch) {
        if (!textIndex.has(item.text)) {
          textIndex.set(item.text, uniqueTexts.length);
          uniqueTexts.push(item.text);
        }
      }
      let results = null;
      try {
        if (uniqueTexts.length === 1) {
          const single = await runtime.sendMessage({ type: "xvd-translate", text: uniqueTexts[0], targetLang: lang, uiLang });
          results = [single];
        } else {
          const res = await runtime.sendMessage({ type: "xvd-translate-batch", texts: uniqueTexts, targetLang: lang, uiLang });
          if (res && res.ok && Array.isArray(res.results) && res.results.length === uniqueTexts.length) {
            results = res.results;
          } else {
            // 兼容仅处理单条消息的环境
            results = await Promise.all(
              uniqueTexts.map((text) => runtime.sendMessage({ type: "xvd-translate", text, targetLang: lang, uiLang }).catch(() => ({ ok: false })))
            );
          }
        }
      } catch {
        results = uniqueTexts.map(() => ({ ok: false, message: ui("updated") }));
      }
      inflightBatches--;
      if (torn) return;
      let savedAny = false;
      for (const item of batch) {
        const { st, key, text } = item;
        const result = results && results[textIndex.get(text)];
        if (result && result.ok && typeof result.translatedText === "string") {
          memory.set(key, result.translatedText);
          while (memory.size > SESSION_CACHE_MAX) memory.delete(memory.keys().next().value);
          savedAny = true;
        }
        if (settings.targetLang !== lang || (st.textEl.isConnected && textOf(st.textEl) !== text)) {
          st.status = "idle";
          maybeTranslate(st);
        } else if (result && result.ok && typeof result.translatedText === "string") {
          st.translated = result.translatedText.trim();
          st.lang = lang;
          st.status = "done";
          render(st);
        } else {
          st.status = "error";
          st.error = (result && result.message) || ui("error");
          render(st);
        }
      }
      if (savedAny) persistMemorySoon();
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

    function processAll(rootNode, skipPrune) {
      if (torn) return;
      if (!aliveRuntime()) {
        teardown();
        return;
      }
      // 先读完已保存的设置（译文语言、自动翻译）再处理，避免用默认设置误翻译。
      if (!settingsReady && storageArea()) return;
      for (const el of candidates(rootNode || doc)) {
        const st = ensureUI(el);
        if (!io) st.visible = true;
        maybeTranslate(st);
      }
      if (skipPrune) return;
      // 清掉已被移除的节点。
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

    function teardown() {
      if (torn) return;
      torn = true;
      try {
        mo.disconnect();
      } catch {
        /* ignore */
      }
      try {
        if (io) io.disconnect();
      } catch {
        /* ignore */
      }
      if (win) {
        win.clearTimeout(timer);
        win.clearTimeout(batchTimer);
        win.clearTimeout(cacheSaveTimer);
      }
      for (const el of known) {
        const st = states.get(el);
        if (st && st.root && st.root.isConnected) st.root.remove();
      }
      known.clear();
      if (globalThis.__XVDT_STARTED) globalThis.__XVDT_STARTED = null;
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
          /* maybeTranslate 会决定 */
        }
        if (settings.autoTranslate) st.requested = st.requested || false;
        maybeTranslate(st);
      }
      processAll(doc);
    }

    // v1.4.5：增量收集新加入的 DOM 子树，避免每次微小的页面变动都全量 querySelectorAll。
    let timer = 0;
    const pendingRoots = new Set();
    let needsPrune = false;

    function flushPending() {
      if (torn) return;
      try {
        const roots = [...pendingRoots];
        pendingRoots.clear();
        const prune = needsPrune;
        needsPrune = false;
        if (!roots.length && !prune) return;
        if (roots.length > 25 || roots.includes(doc)) {
          processAll(doc, false);
          return;
        }
        for (const r of roots) {
          if (r && r.isConnected !== false) processAll(r, true);
        }
        if (prune) {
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
      } catch (error) {
        if (globalThis.__XVD_TEST) (globalThis.__XVD_ERRORS || (globalThis.__XVD_ERRORS = [])).push(String(error && error.stack));
      }
    }

    function schedule() {
      if (!win || torn) return;
      if (timer) return;
      timer = win.setTimeout(() => {
        timer = 0;
        flushPending();
      }, 60);
    }

    function isIgnoredNode(n) {
      if (!n || n.nodeType !== 1) return true;
      const tag = n.tagName;
      if (tag === "SVG" || tag === "PATH" || tag === "STYLE" || tag === "SCRIPT" || tag === "VIDEO") return true;
      if (n.classList && (n.classList.contains("xvdt-root") || n.classList.contains("xvd-root") || n.classList.contains("xvd-sub-stage") || n.classList.contains("xvd-sub-btn"))) return true;
      return false;
    }

    const mo = new win.MutationObserver((records) => {
      if (torn) return;
      let queued = false;
      for (const r of records) {
        if (r.target && r.target.closest && r.target.closest(".xvdt-root, .xvd-root, .xvd-sub-stage")) continue;
        if (r.removedNodes && r.removedNodes.length) {
          needsPrune = true;
          queued = true;
        }
        for (const n of r.addedNodes || []) {
          if (isIgnoredNode(n)) continue;
          pendingRoots.add(n);
          queued = true;
        }
      }
      if (queued) schedule();
    });
    // v1.4.5：不再监听 characterData（视频倒计时、浏览数滚动会高频触发），仅增量观察 childList。
    mo.observe(doc.documentElement || doc, { childList: true, subtree: true });

    function applySettings(next) {
      let changed = false;
      if (typeof next.autoTranslate === "boolean" && next.autoTranslate !== settings.autoTranslate) {
        settings.autoTranslate = next.autoTranslate;
        changed = true;
      }
      const lang = next.targetLang === undefined ? null : normalizeLang(next.targetLang);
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
          settingsReady = true;
          if (saved) applySettings(saved);
          processAll(doc);
        })
        .catch(() => {
          settingsReady = true;
          processAll(doc);
        });
      try {
        chrome.storage.onChanged.addListener((changes, areaName) => {
          if (changes.uiLang && (!areaName || areaName === "sync" || areaName === "local")) applyUiLang(changes.uiLang.newValue);
          if (areaName && areaName !== "local") return;
          const next = {};
          if (changes.autoTranslate) next.autoTranslate = changes.autoTranslate.newValue;
          if (changes.targetLang) next.targetLang = changes.targetLang.newValue;
          applySettings(next);
        });
      } catch {
        /* ignore */
      }
      try {
        const sync = chrome.storage && chrome.storage.sync;
        if (sync) {
          Promise.resolve(sync.get({ uiLang: "zh" }))
            .then((saved) => {
              if (saved) applyUiLang(saved.uiLang);
            })
            .catch(() => {});
        }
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

  globalThis.__XVDT_API = { shouldTranslateText, shouldTranslateToEnglish, shouldTranslateFor, normalizeLang, textOf };
  start();
})();
