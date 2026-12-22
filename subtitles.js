// v1.4.5：X 视频自动中英双语字幕（原生无感风格）。
// 1) 优先读取视频自带的 HLS / WebVTT 字幕轨及浏览器 textTracks（0 配置秒出）。
// 2) 无自带字幕轨时，若已在弹窗配置语音识别（Groq 免费极速 / OpenAI / 本地 Whisper），自动提取轻量音轨识别并批量翻译。
// 3) 播放器内以 X 原生半透明圆角样式叠加双语字幕，支持一键开关与导出双语 .srt，并与分享菜单联动。

(function xvdSubtitles() {
  "use strict";

  const DEFAULTS = { autoSubtitles: true, targetLang: "zh-CN" };
  const SVG_NS = "http://www.w3.org/2000/svg";
  const CC_PATH =
    "M19.5 4h-15C3.12 4 2 5.12 2 6.5v11C2 18.88 3.12 20 4.5 20h15c1.38 0 2.5-1.12 2.5-2.5v-11C22 5.12 20.88 4 19.5 4zm.5 13.5c0 .28-.22.5-.5.5h-15c-.28 0-.5-.22-.5-.5v-11c0-.28.22-.5.5-.5h15c.28 0 .5.22.5.5v11zM6 13h4v2H6v-2zm6 0h6v2h-6v-2zm-6-3h8v2H6v-2zm10 0h2v2h-2v-2z";

  const STRINGS = {
    zh: {
      pill: "双语",
      pillOn: "双语字幕（点击关闭）",
      pillOff: "开启双语字幕",
      loading: "生成字幕…",
      setupKey: "配置语音识别",
      readyToast: "已开启双语字幕",
      offToast: "已关闭双语字幕",
      srtSaved: "已下载双语字幕 (.srt)",
      noVideo: "未找到当前推文的视频",
      noCues: "请先生成双语字幕再下载",
      updated: "扩展程序已更新，请刷新页面",
      fail: "双语字幕生成失败，请稍后再试",
    },
    en: {
      pill: "CC",
      pillOn: "Bilingual subtitles (click to hide)",
      pillOff: "Show bilingual subtitles",
      loading: "Generating…",
      setupKey: "Set up ASR",
      readyToast: "Bilingual subtitles on",
      offToast: "Subtitles hidden",
      srtSaved: "Downloaded bilingual .srt",
      noVideo: "No video found in this post",
      noCues: "Generate subtitles first",
      updated: "Extension updated, please refresh the page",
      fail: "Couldn't generate subtitles",
    },
  };

  function runtimeOf() {
    try {
      if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id && chrome.runtime.sendMessage) return chrome.runtime;
    } catch {
      /* ignore */
    }
    return globalThis.__XVD_TEST || null;
  }

  function storageLocal() {
    try {
      if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) return chrome.storage.local;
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

  function srtTime(sec) {
    const ms = Math.max(0, Math.round(Number(sec || 0) * 1000));
    const pad = (n, w = 2) => String(n).padStart(w, "0");
    return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
  }

  function buildSrt(cues) {
    return (
      (cues || [])
        .map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${[c.dst, c.text].filter(Boolean).join("\n")}`)
        .join("\n\n") + "\n"
    );
  }

  // 二分查找当前播放时间对应的字幕条目，O(log n)。
  function findCueIndex(cues, time) {
    if (!cues || !cues.length || !Number.isFinite(time)) return -1;
    let lo = 0;
    let hi = cues.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start <= time) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (ans >= 0 && time <= cues[ans].end + 0.08) return ans;
    return -1;
  }

  function mediaIdFromUrl(raw) {
    const s = String(raw || "");
    const m = s.match(/\/(?:amplify_video_thumb|ext_tw_video_thumb|amplify_video|ext_tw_video|tweet_video_thumb|tweet_video)\/(\d{5,25})\//);
    return m ? m[1] : "";
  }

  function mediaIdFromVideo(video) {
    if (!video) return "";
    const candidates = [video.getAttribute("poster") || "", video.currentSrc || "", video.getAttribute("src") || ""];
    for (const srcEl of video.querySelectorAll("source")) candidates.push(srcEl.getAttribute("src") || "");
    const holder = video.closest("[data-testid='videoPlayer'], [data-testid='videoComponent']") || video.parentElement;
    if (holder) {
      for (const img of holder.querySelectorAll("img[src*='twimg.com']")) candidates.push(img.getAttribute("src") || "");
    }
    for (const u of candidates) {
      const id = mediaIdFromUrl(u);
      if (id) return id;
    }
    return "";
  }

  function pairTargetLang(sourceLang, preferred) {
    const src = String(sourceLang || "").toLowerCase();
    const pref = normalizeLang(preferred);
    const isZh = /^(zh|chinese|mandarin|cantonese|yue)/.test(src);
    const isEn = /^(en|english)/.test(src);
    if (pref === "en") return isEn ? "zh-CN" : "en";
    return isZh ? "en" : pref;
  }

  function guessLangFromText(text) {
    const s = String(text || "");
    const han = (s.match(/[\u4e00-\u9fff]/g) || []).length;
    const kana = (s.match(/[\u3040-\u30ff]/g) || []).length;
    const hangul = (s.match(/[\uac00-\ud7af]/g) || []).length;
    const latin = (s.match(/[A-Za-z]/g) || []).length;
    if (kana > 2) return "ja";
    if (hangul > 2) return "ko";
    if (han > latin / 3) return "zh";
    return "en";
  }

  function ccSvg(doc) {
    const svg = doc.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", "xvd-sub-icon");
    const path = doc.createElementNS(SVG_NS, "path");
    path.setAttribute("d", CC_PATH);
    svg.appendChild(path);
    return svg;
  }

  function boot(doc, runtime) {
    const win = doc.defaultView;
    const INSTANCE_ID = String(Date.now()) + "_" + Math.random().toString(36).slice(2, 8);
    try {
      if (doc.documentElement && doc.documentElement.dataset) doc.documentElement.dataset.xvdSubsActive = INSTANCE_ID;
      for (const old of doc.querySelectorAll(".xvd-sub-stage, .xvd-sub-btn")) old.remove();
    } catch {
      /* ignore */
    }
    const settings = { ...DEFAULTS };
    let uiLang = "zh";
    let asrReady = false;
    let torn = false;

    const tracked = new Map(); // video -> state
    const byKey = new Map(); // cacheKey (mediaId or tweetId) -> cues result
    const BY_KEY_MAX = 80;
    function cachePut(key, val) {
      if (!key) return;
      byKey.delete(key);
      byKey.set(key, val);
      while (byKey.size > BY_KEY_MAX) byKey.delete(byKey.keys().next().value);
    }

    function t(key) {
      const helpers = globalThis.__XVD_HELPERS;
      const lang = helpers && typeof helpers.uiLang === "function" ? normalizeUiLang(helpers.uiLang()) : uiLang;
      return (STRINGS[lang] || STRINGS.zh)[key];
    }

    function currentUiLang() {
      const helpers = globalThis.__XVD_HELPERS;
      return helpers && typeof helpers.uiLang === "function" ? normalizeUiLang(helpers.uiLang()) : uiLang;
    }

    function toast(message, isError) {
      const helpers = globalThis.__XVD_HELPERS;
      if (helpers && typeof helpers.toast === "function") {
        helpers.toast(message, !!isError);
      }
    }

    function aliveRuntime() {
      if (doc.documentElement && doc.documentElement.dataset && doc.documentElement.dataset.xvdSubsActive && doc.documentElement.dataset.xvdSubsActive !== INSTANCE_ID) {
        return false;
      }
      if (globalThis.__XVD_TEST) return true;
      try {
        return !!(chrome && chrome.runtime && chrome.runtime.id);
      } catch {
        return false;
      }
    }

    function refreshAsrStatus() {
      if (!aliveRuntime()) return;
      Promise.resolve(runtime.sendMessage({ type: "xvd-subtitle-status" }))
        .then((res) => {
          if (res && res.ok) asrReady = !!res.ready;
        })
        .catch(() => {});
    }

    function videoContext(video) {
      const helpers = globalThis.__XVD_HELPERS || {};
      const article =
        typeof helpers.postContainerOf === "function"
          ? helpers.postContainerOf(video)
          : video.closest("article, [data-testid='cellInnerDiv']");
      let status = article && typeof helpers.statusFromArticle === "function" ? helpers.statusFromArticle(article) : null;
      if (!status && typeof helpers.parseStatusHref === "function" && doc.location) {
        status = helpers.parseStatusHref(doc.location.href);
      }
      if (!status && doc.location) {
        const m = String(doc.location.pathname || "").match(/^\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d+)/);
        if (m) status = { screenName: m[1], id: m[2] };
      }
      let mediaIndex = 0;
      if (article) {
        const vids = [...article.querySelectorAll("video")];
        const idx = vids.indexOf(video);
        if (idx >= 0) mediaIndex = idx;
      }
      const mediaId = mediaIdFromVideo(video);
      return { article, status, mediaId, mediaIndex };
    }

    function cacheKeyOf(ctx, lang) {
      const id = ctx.mediaId || (ctx.status && ctx.status.id ? ctx.status.id + "_" + ctx.mediaIndex : "");
      return id ? id + ":" + normalizeLang(lang) : "";
    }

    function mountHostFor(video) {
      return video.closest("[data-testid='videoPlayer']") || video.closest("[data-testid='videoComponent']") || video.parentElement;
    }

    // 尝试直接读取浏览器已加载的 <video>.textTracks 作为免费备用字幕源。
    async function tryDomTextTracks(video) {
      let picked = null;
      const rawCues = [];
      try {
        const tracks = video && video.textTracks;
        if (!tracks || !tracks.length) return null;
        for (let i = 0; i < tracks.length; i++) {
          const tr = tracks[i];
          if (!tr || (tr.kind && tr.kind !== "captions" && tr.kind !== "subtitles")) continue;
          if (tr.cues && tr.cues.length) {
            picked = tr;
            break;
          }
        }
        if (!picked || !picked.cues || !picked.cues.length) return null;
        for (let i = 0; i < picked.cues.length; i++) {
          const c = picked.cues[i];
          if (!c) continue;
          const text = String(c.text || "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
          if (!text) continue;
          const start = Number(c.startTime) || 0;
          const end = Math.max(start + 0.2, Number(c.endTime) || start + 2);
          rawCues.push({ start, end, text });
        }
      } catch {
        return null;
      }
      if (!rawCues.length) return null;
      const srcLang = picked.language || guessLangFromText(rawCues.map((c) => c.text).join(" "));
      const tl = pairTargetLang(srcLang, settings.targetLang);
      // 分批调用背景批量翻译（每次最多 50 条）
      const dsts = new Array(rawCues.length).fill("");
      for (let i = 0; i < rawCues.length; i += 45) {
        const slice = rawCues.slice(i, i + 45).map((c) => c.text);
        const res = await runtime.sendMessage({ type: "xvd-translate-batch", texts: slice, targetLang: tl, uiLang: currentUiLang() }).catch(() => null);
        if (res && res.ok && Array.isArray(res.results)) {
          res.results.forEach((r, idx) => {
            if (r && r.ok && r.translatedText) dsts[i + idx] = r.translatedText.trim();
          });
        }
      }
      return {
        ok: true,
        source: "dom-track",
        sourceLang: srcLang,
        targetLang: tl,
        cues: rawCues.map((c, i) => ({ ...c, dst: dsts[i] || "" })),
      };
    }

    function updateCueDisplay(st) {
      if (!st.showing || !st.cues || !st.cues.length) {
        st.box.hidden = true;
        st.lastIdx = -1;
        return;
      }
      const idx = findCueIndex(st.cues, st.video.currentTime);
      if (idx === st.lastIdx) return;
      st.lastIdx = idx;
      if (idx < 0) {
        st.box.hidden = true;
        return;
      }
      const cue = st.cues[idx];
      const primary = cue.dst || cue.text || "";
      const secondary = cue.dst && cue.text && cue.dst !== cue.text ? cue.text : "";
      st.dstEl.textContent = primary;
      st.dstEl.hidden = !primary;
      st.srcEl.textContent = secondary;
      st.srcEl.hidden = !secondary;
      st.box.hidden = !primary && !secondary;
    }

    function stopRaf(st) {
      if (st.raf && win && win.cancelAnimationFrame) {
        win.cancelAnimationFrame(st.raf);
        st.raf = 0;
      }
    }

    function ensureRaf(st) {
      if (torn || !win || !win.requestAnimationFrame) return;
      if (st.raf) return;
      if (!st.showing || !st.cues || !st.cues.length || st.video.paused || st.video.ended || !st.video.isConnected) return;
      const tick = () => {
        st.raf = 0;
        if (torn || !st.showing || !st.cues || !st.cues.length || st.video.paused || st.video.ended || !st.video.isConnected) return;
        updateCueDisplay(st);
        st.raf = win.requestAnimationFrame(tick);
      };
      st.raf = win.requestAnimationFrame(tick);
    }

    function updateButton(st) {
      const btn = st.btn;
      if (!btn) return;
      btn.classList.toggle("xvd-sub-btn-on", !!st.showing);
      btn.classList.toggle("xvd-sub-btn-loading", !!st.loading);
      btn.classList.toggle("xvd-sub-btn-setup", !!st.needsKey);
      btn.setAttribute("aria-pressed", st.showing ? "true" : "false");
      if (st.loading) {
        st.btnLabel.textContent = t("loading");
        btn.title = t("loading");
      } else if (st.needsKey) {
        st.btnLabel.textContent = t("setupKey");
        btn.title = t("setupKey");
      } else {
        st.btnLabel.textContent = t("pill");
        btn.title = st.showing ? t("pillOn") : t("pillOff");
      }
      // 小尺寸视频卡片上降低字幕底部抬高，避免遮挡画面主体。
      let rect = null;
      try {
        rect = st.host && st.host.getBoundingClientRect ? st.host.getBoundingClientRect() : null;
      } catch {
        rect = null;
      }
      const compact = rect && rect.height > 0 && rect.height < 260;
      st.stage.classList.toggle("xvd-sub-compact", !!compact);
      let isFs = false;
      try {
        isFs = !!(doc.fullscreenElement && (doc.fullscreenElement === st.host || (typeof doc.fullscreenElement.contains === "function" && doc.fullscreenElement.contains(st.host))));
      } catch {
        isFs = false;
      }
      st.stage.classList.toggle("xvd-sub-fullscreen", isFs);
    }

    async function loadSubtitles(st, options = {}) {
      const { manual = false, nativeOnly = false, force = false } = options;
      if (!aliveRuntime()) {
        teardown();
        return null;
      }
      const ctx = videoContext(st.video);
      if (!ctx.status || !ctx.status.id) {
        if (manual) toast(t("noVideo"), true);
        return null;
      }
      const reqLang = settings.targetLang;
      const key = cacheKeyOf(ctx, reqLang);
      if (!force && key && byKey.has(key)) {
        const hit = byKey.get(key);
        st.cues = hit.cues;
        st.lang = reqLang;
        st.needsKey = false;
        st.showing = true;
        st.lastIdx = -1;
        updateButton(st);
        updateCueDisplay(st);
        ensureRaf(st);
        return hit;
      }
      if (st.loading && st.loadingLang === reqLang) return st.pendingJob || null;
      const gen = (st.reqGen || 0) + 1;
      st.reqGen = gen;
      st.loading = true;
      st.loadingLang = reqLang;
      st.needsKey = false;
      updateButton(st);

      const job = (async () => {
        let res = null;
        try {
          res = await runtime.sendMessage({
            type: "xvd-subtitles",
            tweetId: ctx.status.id,
            screenName: ctx.status.screenName,
            mediaId: ctx.mediaId,
            mediaIndex: ctx.mediaIndex,
            targetLang: reqLang,
            uiLang: currentUiLang(),
            nativeOnly,
            force,
          });
        } catch {
          res = { ok: false, error: "updated", message: t("updated") };
        }
        if ((!res || !res.ok) && (res?.error === "no-key" || res?.error === "no-track" || res?.error === "no-video")) {
          const domRes = await tryDomTextTracks(st.video).catch(() => null);
          if (domRes && domRes.ok) res = domRes;
        }
        if (res && res.ok && Array.isArray(res.cues) && res.cues.length && key) {
          cachePut(key, res);
        }
        // 若请求期间用户切换了译文语言或发起了更新的请求，丢弃过期写入以免语言错配。
        if (st.reqGen !== gen) return res;
        st.loading = false;
        st.loadingLang = "";
        st.pendingJob = null;
        if (!st.video.isConnected || torn) return res;
        if (settings.targetLang !== reqLang) {
          updateButton(st);
          if (st.showing || manual) return loadSubtitles(st, { manual, nativeOnly, force });
          return res;
        }
        if (res && res.ok && Array.isArray(res.cues) && res.cues.length) {
          st.cues = res.cues;
          st.lang = reqLang;
          st.needsKey = false;
          if (!st.userOff || manual) {
            st.showing = true;
            st.lastIdx = -1;
            updateCueDisplay(st);
            ensureRaf(st);
            if (manual) toast(t("readyToast"), false);
          }
        } else if (manual) {
          if (res && res.error === "no-key") st.needsKey = true;
          toast((res && res.message) || t("fail"), true);
        }
        updateButton(st);
        return res;
      })();
      st.pendingJob = job;
      return job;
    }

    function hideSubtitles(st, manual) {
      st.showing = false;
      if (manual) st.userOff = true;
      st.lastIdx = -1;
      stopRaf(st);
      updateCueDisplay(st);
      updateButton(st);
      if (manual) toast(t("offToast"), false);
    }

    function toggleVideo(st) {
      if (st.needsKey && !st.loading) {
        st.needsKey = false;
        updateButton(st);
        runtime.sendMessage({ type: "xvd-open-options" }).catch(() => {});
        return;
      }
      if (st.showing) {
        hideSubtitles(st, true);
        return;
      }
      st.userOff = false;
      if (st.cues && st.cues.length && st.lang === settings.targetLang) {
        st.showing = true;
        st.lastIdx = -1;
        updateButton(st);
        updateCueDisplay(st);
        ensureRaf(st);
        toast(t("readyToast"), false);
        return;
      }
      void loadSubtitles(st, { manual: true, nativeOnly: false });
    }

    function maybeAutoLoad(st) {
      if (!settings.autoSubtitles || st.userOff || st.showing || st.loading) return;
      if (!st.video.isConnected) return;
      // 静音自动播放只尝试零成本的缓存与原生字幕轨，不消耗语音识别额度；
      // 当用户取消静音真正观看且已配置语音识别时，自动识别并生成双语字幕。
      const unmuted = !st.video.muted && st.video.volume > 0;
      if (unmuted && asrReady) {
        if (st.autoAsrTried) return;
        st.autoAsrTried = true;
        void loadSubtitles(st, { manual: false, nativeOnly: false });
      } else {
        if (st.autoNativeTried) return;
        st.autoNativeTried = true;
        void loadSubtitles(st, { manual: false, nativeOnly: true });
      }
    }

    function attachVideo(video) {
      if (!video || tracked.has(video) || !video.isConnected) return;
      if (video.closest(".xvd-root")) return;
      const host = mountHostFor(video);
      if (!host) return;

      if (win && typeof win.getComputedStyle === "function") {
        try {
          if (win.getComputedStyle(host).position === "static") host.style.position = "relative";
        } catch {
          /* ignore */
        }
      }

      // 防止热重载或嵌套容器切换后残留重复节点（保留其他仍在跟踪的引用视频节点）
      const activeOwn = new Set();
      for (const s of tracked.values()) {
        if (s.stage) activeOwn.add(s.stage);
        if (s.btn) activeOwn.add(s.btn);
      }
      for (const old of host.querySelectorAll(".xvd-sub-stage, .xvd-sub-btn")) {
        if (!activeOwn.has(old)) old.remove();
      }

      const stage = doc.createElement("div");
      stage.className = "xvd-sub-stage notranslate";
      stage.setAttribute("translate", "no");
      stage.setAttribute("data-xvd", "1");

      const box = doc.createElement("div");
      box.className = "xvd-sub-box";
      box.hidden = true;

      const dstEl = doc.createElement("div");
      dstEl.className = "xvd-sub-dst";
      const srcEl = doc.createElement("div");
      srcEl.className = "xvd-sub-src";
      box.append(dstEl, srcEl);
      stage.appendChild(box);

      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "xvd-sub-btn notranslate";
      btn.setAttribute("translate", "no");
      btn.setAttribute("data-xvd", "1");
      btn.setAttribute("aria-pressed", "false");
      btn.appendChild(ccSvg(doc));
      const btnLabel = doc.createElement("span");
      btnLabel.className = "xvd-sub-btn-label";
      btn.appendChild(btnLabel);

      const st = {
        video,
        host,
        stage,
        box,
        dstEl,
        srcEl,
        btn,
        btnLabel,
        cues: null,
        lang: settings.targetLang,
        showing: false,
        loading: false,
        needsKey: false,
        userOff: false,
        autoNativeTried: false,
        autoAsrTried: false,
        lastIdx: -1,
        raf: 0,
        pendingJob: null,
        cleanup: [],
      };

      const stopBubble = (e) => {
        e.stopPropagation();
        if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      };
      for (const ev of ["pointerdown", "mousedown", "pointerup", "mouseup", "touchstart", "touchend"]) {
        btn.addEventListener(ev, stopBubble, true);
      }
      btn.addEventListener(
        "click",
        (e) => {
          e.preventDefault();
          stopBubble(e);
          toggleVideo(st);
        },
        true
      );

      const on = (el, type, fn, opts) => {
        el.addEventListener(type, fn, opts);
        st.cleanup.push(() => el.removeEventListener(type, fn, opts));
      };
      on(video, "timeupdate", () => updateCueDisplay(st));
      on(video, "seeked", () => {
        st.lastIdx = -1;
        updateCueDisplay(st);
      });
      on(video, "play", () => {
        ensureRaf(st);
        maybeAutoLoad(st);
      });
      on(video, "playing", () => {
        ensureRaf(st);
        maybeAutoLoad(st);
      });
      on(video, "volumechange", () => {
        if (!video.paused) maybeAutoLoad(st);
      });
      on(video, "pause", () => stopRaf(st));
      on(video, "ended", () => {
        stopRaf(st);
        st.box.hidden = true;
        st.lastIdx = -1;
      });
      on(host, "mouseenter", () => {
        host.classList.add("xvd-sub-hover");
        updateButton(st);
      });
      on(host, "mouseleave", () => host.classList.remove("xvd-sub-hover"));
      on(doc, "fullscreenchange", () => updateButton(st));

      host.append(stage, btn);
      tracked.set(video, st);
      updateButton(st);

      // 若之前已缓存同视频字幕，直接就绪；正在播放时立即检查自动字幕。
      const ctx = videoContext(video);
      const key = cacheKeyOf(ctx, settings.targetLang);
      if (key && byKey.has(key)) {
        st.cues = byKey.get(key).cues;
        if (settings.autoSubtitles) {
          st.showing = true;
          updateButton(st);
          updateCueDisplay(st);
          ensureRaf(st);
        }
      } else if (!video.paused) {
        maybeAutoLoad(st);
      }
    }

    function detachVideo(video) {
      const st = tracked.get(video);
      if (!st) return;
      stopRaf(st);
      for (const fn of st.cleanup) {
        try {
          fn();
        } catch {
          /* ignore */
        }
      }
      if (st.stage && st.stage.isConnected) st.stage.remove();
      if (st.btn && st.btn.isConnected) st.btn.remove();
      tracked.delete(video);
    }

    function scanVideos(rootNode) {
      if (torn) return;
      if (!aliveRuntime()) {
        teardown();
        return;
      }
      const root = rootNode || doc;
      if (root.nodeType === 1 && root.tagName === "VIDEO") attachVideo(root);
      if (root.querySelectorAll) {
        for (const v of root.querySelectorAll("video")) attachVideo(v);
      }
      for (const v of [...tracked.keys()]) {
        if (!v.isConnected) detachVideo(v);
      }
    }

    // ---- 供 content.js 分享菜单调用的接口 ----

    function findStateForPost(article, status) {
      if (article && article.isConnected) {
        const v = article.querySelector("video");
        if (v) {
          if (!tracked.has(v)) attachVideo(v);
          return tracked.get(v) || null;
        }
      }
      if (status && status.id) {
        for (const [v, st] of tracked.entries()) {
          if (!v.isConnected) continue;
          const ctx = videoContext(v);
          if (ctx.status && ctx.status.id === status.id) return st;
        }
      }
      return null;
    }

    function toggleForPost(article, status) {
      const st = findStateForPost(article, status);
      if (!st) {
        toast(t("noVideo"), true);
        return;
      }
      toggleVideo(st);
    }

    function hasCues(article, status) {
      const st = findStateForPost(article, status);
      if (st && st.cues && st.cues.length) return true;
      if (status && status.id) {
        const prefix = status.id + "_";
        for (const k of byKey.keys()) {
          if (k.startsWith(prefix)) return true;
        }
      }
      return false;
    }

    function isShowing(article, status) {
      const st = findStateForPost(article, status);
      return !!(st && st.showing);
    }

    function downloadSrt(article, status) {
      const st = findStateForPost(article, status);
      const cues = st && st.cues && st.cues.length ? st.cues : null;
      if (!cues) {
        toast(t("noCues"), true);
        return;
      }
      const handle = String((status && status.screenName) || "x").replace(/[^A-Za-z0-9_]/g, "_") || "x";
      const id = String((status && status.id) || "video").replace(/\D/g, "") || "video";
      const srt = buildSrt(cues);
      const blob = new Blob(["\ufeff" + srt], { type: "text/plain;charset=utf-8" });
      const helpers = globalThis.__XVD_HELPERS;
      try {
        if (helpers && typeof helpers.saveBlob === "function") {
          helpers.saveBlob(blob, `${handle}_${id}_bilingual.srt`);
        } else {
          const url = URL.createObjectURL(blob);
          const a = doc.createElement("a");
          a.href = url;
          a.download = `${handle}_${id}_bilingual.srt`;
          a.style.display = "none";
          const parent = doc.body || doc.documentElement;
          if (parent) {
            parent.appendChild(a);
            a.click();
            a.remove();
          }
          if (win && win.setTimeout) win.setTimeout(() => URL.revokeObjectURL(url), 60000);
        }
        toast(t("srtSaved"), false);
      } catch {
        toast(t("fail"), true);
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
      for (const v of [...tracked.keys()]) detachVideo(v);
      if (globalThis.__XVD_SUBS) globalThis.__XVD_SUBS = null;
    }

    // 增量监听：只关心新增的 <video> 节点，绝不拖慢时间轴滚动。
    const mo = new win.MutationObserver((records) => {
      if (torn) return;
      let removed = false;
      for (const r of records) {
        if (r.removedNodes && r.removedNodes.length) removed = true;
        for (const n of r.addedNodes || []) {
          if (!n || n.nodeType !== 1) continue;
          if (n.classList && (n.classList.contains("xvd-sub-stage") || n.classList.contains("xvd-sub-btn") || n.classList.contains("xvd-root") || n.classList.contains("xvdt-root"))) continue;
          if (n.tagName === "VIDEO") attachVideo(n);
          else if (n.querySelector && n.querySelector("video")) scanVideos(n);
        }
      }
      if (removed && tracked.size) {
        for (const v of [...tracked.keys()]) if (!v.isConnected) detachVideo(v);
      }
    });
    mo.observe(doc.documentElement || doc, { childList: true, subtree: true });

    const local = storageLocal();
    if (local) {
      Promise.resolve(local.get(DEFAULTS))
        .then((saved) => {
          if (saved) {
            settings.autoSubtitles = saved.autoSubtitles !== false;
            settings.targetLang = normalizeLang(saved.targetLang);
          }
          refreshAsrStatus();
          scanVideos(doc);
        })
        .catch(() => scanVideos(doc));

      try {
        const sync = chrome.storage && chrome.storage.sync;
        if (sync) {
          Promise.resolve(sync.get({ uiLang: "zh" }))
            .then((saved) => {
              if (saved) uiLang = normalizeUiLang(saved.uiLang);
              for (const st of tracked.values()) updateButton(st);
            })
            .catch(() => {});
        }
      } catch {
        /* ignore */
      }

      try {
        chrome.storage.onChanged.addListener((changes, areaName) => {
          if (changes.uiLang && (!areaName || areaName === "sync" || areaName === "local")) {
            uiLang = normalizeUiLang(changes.uiLang.newValue);
            for (const st of tracked.values()) updateButton(st);
          }
          if (areaName && areaName !== "local") return;
          if (changes.autoSubtitles) {
            settings.autoSubtitles = changes.autoSubtitles.newValue !== false;
            if (settings.autoSubtitles) {
              for (const st of tracked.values()) if (!st.video.paused) maybeAutoLoad(st);
            }
          }
          if (changes.targetLang) {
            const next = normalizeLang(changes.targetLang.newValue);
            if (next !== settings.targetLang) {
              settings.targetLang = next;
              for (const st of tracked.values()) {
                st.cues = null;
                st.lastIdx = -1;
                if (st.showing) void loadSubtitles(st, { manual: false, nativeOnly: !asrReady });
              }
            }
          }
          if (changes.asrKey || changes.asrProvider || changes.asrBase || changes.asrModel) {
            refreshAsrStatus();
            for (const st of tracked.values()) {
              st.needsKey = false;
              st.autoAsrTried = false;
              updateButton(st);
            }
          }
        });
      } catch {
        /* ignore */
      }
    } else {
      scanVideos(doc);
    }

    const api = { toggleForPost, downloadSrt, hasCues, isShowing, scanVideos, findCueIndex, buildSrt };
    globalThis.__XVD_SUBS = api;
    return api;
  }

  function start() {
    const runtime = runtimeOf();
    if (!runtime || typeof runtime.sendMessage !== "function") return null;
    if (globalThis.__XVD_SUBS_DOC === document && globalThis.__XVD_SUBS) return globalThis.__XVD_SUBS;
    globalThis.__XVD_SUBS_DOC = document;
    return boot(document, runtime);
  }

  globalThis.__XVD_SUBS_UTILS = { findCueIndex, buildSrt, mediaIdFromUrl, pairTargetLang };
  start();
})();
