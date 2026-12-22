// 后台服务：只在用户打开分享菜单、按下「下载视频」或选择清晰度时，向 X 的公开界面读取视频网址，
// 再用浏览器自己的下载功能保存文件。不读 cookie，也不把数据送到其他网站。

import { pickDownload, listVariants, findVariant, listPhotos, normalizePhotoUrl, describeVideoFailure } from "./lib/media.js";
import { parseMasterPlaylist, parseMediaPlaylist, parseVtt, cuesFromTranscription, pairTargetLang, guessLang, chunkTexts } from "./lib/subs.js";

const CACHE_MS = 5 * 60 * 1000;
const cache = new Map();
const inflightTweets = new Map();
// v1.5.0：syndication 接口被拒（403/429）时，10 分钟内直接改用 FxTwitter，不再白等一次。
let syndicationBlockedUntil = 0;

// v1.5.0：Service Worker 休眠后内存缓存会消失，用 chrome.storage.session 做第二层缓存（关闭浏览器即清空）。
const sessionArea = (() => {
  try {
    return chrome.storage && chrome.storage.session ? chrome.storage.session : null;
  } catch {
    return null;
  }
})();

async function sessionGet(key) {
  if (!sessionArea) return undefined;
  try {
    const o = await sessionArea.get(key);
    return o ? o[key] : undefined;
  } catch {
    return undefined;
  }
}

let sessionWrites = 0;
function sessionSet(key, value) {
  if (!sessionArea) return;
  try {
    sessionArea.set({ [key]: value }).catch(() => sessionArea.clear().catch(() => {}));
    if (++sessionWrites % 40 === 0 && sessionArea.getBytesInUse) {
      sessionArea.getBytesInUse(null).then((n) => {
        if (n > 8 * 1024 * 1024) sessionArea.clear().catch(() => {});
      }).catch(() => {});
    }
  } catch {
    /* ignore */
  }
}

function syndicationToken(id) {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, "");
}

let currentUiLang = "zh";
function normalizeUiLang(lang) {
  return lang === "en" ? "en" : "zh";
}
function resolveUiLang(message) {
  if (message && (message.uiLang === "en" || message.uiLang === "zh")) return message.uiLang;
  return currentUiLang;
}
function updateActionTitle(lang) {
  try {
    if (chrome.action && typeof chrome.action.setTitle === "function") {
      chrome.action.setTitle({ title: lang === "en" ? "X Helper" : "X 助手" });
    }
  } catch {
    /* ignore */
  }
}
(async () => {
  try {
    const area = (chrome.storage && (chrome.storage.sync || chrome.storage.local)) || null;
    if (area) {
      const saved = await area.get({ uiLang: "zh" });
      if (saved && saved.uiLang) currentUiLang = normalizeUiLang(saved.uiLang);
      updateActionTitle(currentUiLang);
    }
  } catch {
    /* ignore */
  }
})();
try {
  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (changes.uiLang && (!areaName || areaName === "sync" || areaName === "local")) {
        currentUiLang = normalizeUiLang(changes.uiLang.newValue);
        updateActionTitle(currentUiLang);
      }
    });
  }
} catch {
  /* ignore */
}

const MESSAGES = {
  "bad-id": "这条推文的编号不正确",
  missing: "找不到这条公开推文。它可能是非公开、已删除，或编号不对",
  http: "无法读取这条公开推文，请稍后再试",
  parse: "X 返回的数据无法读取",
  "no-quote": "找不到引用推文的视频",
  "no-video": "这条推文没有可下载的公开视频",
  "no-mp4": "这个视频没有可直接保存的 MP4",
  "bad-index": "找不到这个视频",
  network: "连接失败，请稍后再试",
  download: "浏览器无法开始下载",
  empty: "无法读取这条推文的数据",
  "bad-url": "这个清晰度不属于这条推文，请重新打开菜单",
  restricted: "此推文为锁推或受年龄限制，无法通过公开接口读取视频",
  "hls-only": "这个视频只提供 HLS 流（没有可直接保存的 MP4），暂不支持下载",
  "external-or-article": "这条推文的视频是外部嵌入或 X 文章内的视频，无法直接下载",
  "photo-url": "这个图片网址不是 X 的推文图片",
  "photo-fetch": "读取原图失败，请稍后再试",
  "photo-large": "这张原图太大，无法复制，请改用「下载图片」",
  screenshot: "无法截图：这个页面不允许扩展程序截图（例如 chrome:// 或 Chrome 应用商店）",
};

const MESSAGES_EN = {
  "bad-id": "Invalid post ID",
  missing: "Couldn't find this public post. It may be private, deleted, or invalid",
  http: "Couldn't load this public post. Please try again later",
  parse: "Couldn't read the response from X",
  "no-quote": "Couldn't find the quoted post's video",
  "no-video": "No downloadable public video in this post",
  "no-mp4": "This video has no direct MP4 stream to save",
  "bad-index": "Couldn't find that video",
  network: "Network error, please try again later",
  download: "Browser couldn't start the download",
  empty: "Couldn't read this post's data",
  "bad-url": "That quality doesn't match this post, please reopen the menu",
  restricted: "This post is protected or age-restricted and can't be accessed publicly",
  "hls-only": "This video is HLS-only (no direct MP4) and can't be downloaded yet",
  "external-or-article": "Embedded external or X Article videos can't be downloaded directly",
  "photo-url": "Not a valid X post image URL",
  "photo-fetch": "Failed to fetch the original image, please try again",
  "photo-large": "This image is too large to copy, try \"Download images\" instead",
  screenshot: "Can't capture this page (restricted browser page like chrome:// or Web Store)",
};

function fail(error, uiLang) {
  const table = normalizeUiLang(uiLang || currentUiLang) === "en" ? MESSAGES_EN : MESSAGES;
  return { ok: false, error, message: table[error] || table.network };
}

function allowedSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  const raw = sender.url || sender.tab?.url || "";
  if (!raw) return true;
  if (raw.startsWith(`chrome-extension://${chrome.runtime.id}/`)) return true;
  try {
    const host = new URL(raw).hostname;
    return (
      host === "x.com" ||
      host === "twitter.com" ||
      host.endsWith(".x.com") ||
      host.endsWith(".twitter.com")
    );
  } catch {
    return false;
  }
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

// FxTwitter 的推文数据转成与 syndication 相同的结构，让 lib/media.js 不用改就能解析。
export function fxToSyndication(t) {
  if (!t || typeof t !== "object") return null;
  const all = (t.media && Array.isArray(t.media.all) ? t.media.all : null) ||
    [...((t.media && t.media.photos) || []), ...((t.media && t.media.videos) || [])];
  const mediaDetails = all.map((m) => {
    if (!m) return null;
    if (m.type === "photo") {
      return { type: "photo", media_url_https: m.url, original_info: { width: m.width, height: m.height } };
    }
    const variants = Array.isArray(m.variants) && m.variants.length
      ? m.variants
      : (m.formats || []).map((f) => ({ url: f.url, bitrate: f.bitrate || 0, content_type: f.container === "m3u8" ? "application/x-mpegURL" : "video/mp4" }));
    if (!variants.length && m.url) variants.push({ url: m.url, bitrate: 0, content_type: "video/mp4" });
    return {
      type: m.type === "gif" ? "animated_gif" : "video",
      media_url_https: m.thumbnail_url || "",
      original_info: { width: m.width, height: m.height },
      video_info: { variants, duration_millis: Math.round((Number(m.duration) || 0) * 1000) },
    };
  }).filter(Boolean);
  const out = {
    __typename: "Tweet",
    __source: "fxtwitter",
    id_str: String(t.id || ""),
    text: t.text || "",
    user: { screen_name: (t.author && t.author.screen_name) || "", name: (t.author && t.author.name) || "" },
    mediaDetails,
  };
  if (t.article) out.article = t.article;
  if (t.quote) out.quoted_tweet = fxToSyndication(t.quote);
  return out;
}

async function loadFromSyndication(id) {
  const url = `https://cdn.syndication.twimg.com/tweet-result?id=${id}&lang=en&token=${syndicationToken(id)}`;
  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      credentials: "omit",
      redirect: "follow",
      signal: AbortSignal.timeout(6000),
      headers: { accept: "application/json" },
    });
  } catch {
    throw codedError("network");
  }
  if (response.status === 404) throw codedError("missing");
  if (response.status === 403 || response.status === 429 || response.status === 401) {
    syndicationBlockedUntil = Date.now() + 10 * 60 * 1000;
    throw codedError("http");
  }
  const type = response.headers.get("content-type") || "";
  if (!response.ok || !type.includes("json")) throw codedError("http");
  try {
    const data = await response.json();
    if (!data || (!data.id_str && !data.__typename)) throw new Error("empty");
    return data;
  } catch {
    throw codedError("parse");
  }
}

async function loadTweet(id, screenName) {
  if (!/^\d{5,22}$/.test(id)) throw codedError("bad-id");
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
  if (inflightTweets.has(id)) return inflightTweets.get(id);
  const job = (async () => {
    const stored = await sessionGet("t:" + id);
    if (stored && stored.data && Date.now() - stored.at < CACHE_MS) {
      cache.set(id, stored);
      return stored.data;
    }
    let data = null;
    let firstError = null;
    let triedSyndication = false;
    if (Date.now() >= syndicationBlockedUntil) {
      triedSyndication = true;
      // 优先请求 syndication；若 1.2s 内未返回则并行发起 FxTwitter（对冲请求），既省流量又避免慢节点拖累。
      let hedgeTimer = 0;
      let fxHedge = null;
      const startFx = () => {
        if (!fxHedge) {
          fxHedge = fetchFxTweet(id, screenName)
            .then((fx) => (fx ? fxToSyndication(fx) : null))
            .catch(() => null);
        }
        return fxHedge;
      };
      const syndP = loadFromSyndication(id).catch((err) => {
        firstError = err;
        return null;
      });
      data = await new Promise((resolve) => {
        let settled = false;
        const done = (val) => {
          if (settled) return;
          settled = true;
          clearTimeout(hedgeTimer);
          resolve(val);
        };
        let syndDone = false;
        syndP.then((v) => {
          syndDone = true;
          if (v) done(v);
          else {
            clearTimeout(hedgeTimer);
            startFx().then((fv) => done(fv));
          }
        });
        hedgeTimer = setTimeout(() => {
          if (settled || syndDone) return;
          startFx().then((fv) => {
            if (fv) done(fv);
            else if (syndDone) done(null);
          });
        }, 1200);
      });
    }
    if (!data && !triedSyndication) {
      // syndication 冷却中时直接用 FxTwitter 公开接口。
      const fx = await fetchFxTweet(id, screenName);
      data = fx ? fxToSyndication(fx) : null;
    }
    if (!data && !triedSyndication) {
      // FxTwitter 也失败时，再兜底尝试一次 syndication（防止冷却期内服务已恢复）。
      try {
        data = await loadFromSyndication(id);
      } catch (error) {
        firstError = error;
      }
    }
    if (!data) throw firstError && firstError.code === "missing" ? firstError : codedError(firstError ? firstError.code : "missing");
    const entry = { at: Date.now(), data };
    cache.set(id, entry);
    while (cache.size > 200) cache.delete(cache.keys().next().value);
    sessionSet("t:" + id, entry);
    return data;
  })();
  inflightTweets.set(id, job);
  try {
    return await job;
  } finally {
    inflightTweets.delete(id);
  }
}

async function choose(tweetId, message) {
  const data = await loadTweet(tweetId, message.screenName);
  const picked = pickDownload(data, {
    mediaIndex: message.mediaIndex,
    quoted: message.quoted === true,
    fallbackScreenName: message.screenName,
    fallbackTweetId: tweetId,
  });
  if (picked.ok || picked.error !== "fetch-quote" || !picked.quoteId) return picked;
  const quoted = await loadTweet(picked.quoteId);
  return pickDownload(quoted, {
    mediaIndex: message.mediaIndex,
    quoted: false,
    fallbackScreenName: message.screenName,
    fallbackTweetId: picked.quoteId,
  });
}

async function handleDownload(message) {
  const uiLang = resolveUiLang(message);
  const tweetId = String(message.tweetId || "");
  const mediaIndex = Number(message.mediaIndex);
  if (!Number.isInteger(mediaIndex) || mediaIndex < 0 || mediaIndex > 9) return fail("bad-index", uiLang);

  let picked;
  try {
    picked = await choose(tweetId, { ...message, mediaIndex });
  } catch (error) {
    return fail(error.code || "network", uiLang);
  }
  if (!picked.ok) return fail(picked.error || "no-video", uiLang);

  try {
    const downloadId = await chrome.downloads.download({
      url: picked.url,
      filename: picked.filename,
      saveAs: false,
      conflictAction: "uniquify",
    });
    if (!downloadId && downloadId !== 0) return fail("download", uiLang);
    return {
      ok: true,
      filename: picked.filename,
      url: picked.url,
      width: picked.width,
      height: picked.height,
      bitrate: picked.bitrate,
      downloadId,
      message: uiLang === "en" ? `Downloading ${picked.filename}` : `已开始下载 ${picked.filename}`,
    };
  } catch (error) {
    console.error("X Helper download failed", error);
    return fail("download", uiLang);
  }
}

async function safeDownload(url, filename, uiLang) {
  try {
    const downloadId = await chrome.downloads.download({
      url,
      filename,
      saveAs: false,
      conflictAction: "uniquify",
    });
    if (!downloadId && downloadId !== 0) return fail("download", uiLang);
    return { ok: true, downloadId };
  } catch (error) {
    console.error("X Helper download failed", error);
    return fail("download", uiLang);
  }
}

// 列出推文所有视频的所有清晰度。引用推文只有编号时，再读一次引用推文。
async function listForTweet(tweetId, message) {
  const uiLang = resolveUiLang(message);
  const data = await loadTweet(tweetId, message.screenName);
  const options = { fallbackScreenName: message.screenName, fallbackTweetId: tweetId, uiLang };
  let listed = listVariants(data, options);
  if (!listed.ok && listed.error === "fetch-quote" && listed.quoteId) {
    const quoted = await loadTweet(listed.quoteId);
    const inner = listVariants(quoted, { fallbackTweetId: listed.quoteId, uiLang });
    if (!inner.ok) return inner;
    const prefix = uiLang === "en" ? "Quoted post · " : "引用推文 · ";
    listed = {
      ok: true,
      videos: inner.videos.map((video) => ({
        ...video,
        quoted: true,
        title: video.title.startsWith(prefix) ? video.title : `${prefix}${video.title}`,
      })),
    };
  }
  return listed;
}

async function handleVariants(message) {
  const uiLang = resolveUiLang(message);
  const tweetId = String(message.tweetId || "");
  let data = null;
  let listed;
  try {
    data = await loadTweet(tweetId, message.screenName);
    listed = await listForTweet(tweetId, message);
  } catch (error) {
    const code = error.code || "network";
    return fail(code === "missing" ? "restricted" : code, uiLang);
  }
  let photos = [];
  try {
    photos = listPhotos(data, { fallbackScreenName: message.screenName, fallbackTweetId: tweetId }).photos || [];
  } catch {
    photos = [];
  }
  if (!listed.ok) {
    const reason = describeVideoFailure(data, listed.error || "no-video");
    return { ...fail(reason, uiLang), photos };
  }
  return { ok: true, videos: listed.videos, photos };
}

// 下载用户在清晰度列表里选的那一个。网址必须是这条推文列出的其中一个 MP4。
async function handleVariantDownload(message) {
  const uiLang = resolveUiLang(message);
  const tweetId = String(message.tweetId || "");
  const url = typeof message.url === "string" ? message.url : "";
  if (!url) return fail("bad-url", uiLang);
  let listed;
  try {
    listed = await listForTweet(tweetId, message);
  } catch (error) {
    return fail(error.code || "network", uiLang);
  }
  if (!listed.ok) return fail(listed.error || "no-video", uiLang);
  const option = findVariant(listed, url);
  if (!option) return fail("bad-url", uiLang);

  const started = await safeDownload(option.url, option.filename, uiLang);
  if (!started.ok) return started;
  return {
    ok: true,
    downloadId: started.downloadId,
    filename: option.filename,
    url: option.url,
    width: option.width,
    height: option.height,
    bitrate: option.bitrate,
    quality: option.quality,
    message: uiLang === "en" ? `Downloading ${option.filename}` : `已开始下载 ${option.filename}`,
  };
}


// ---- 中英对照翻译 ----
// 先用 translate.googleapis.com；若被限制（例如返回 429 验证页），改用 Chrome 内置翻译使用的 clients5.google.com。
const TRANSLATE_CACHE_MAX = 1000;
const translateCache = new Map();
let gtxBlockedUntil = 0;
const TRANSLATE_ERRORS = {
  empty: "没有可翻译的文字",
  network: "翻译服务连接失败，请稍后再试",
  blocked: "翻译服务暂时无法使用，请稍后再试",
  parse: "翻译结果无法读取",
};
const TRANSLATE_ERRORS_EN = {
  empty: "No text to translate",
  network: "Translation service connection failed, please try again",
  blocked: "Translation service temporarily unavailable, please try again",
  parse: "Couldn't read translation result",
};

function translateFail(error, uiLang) {
  const table = normalizeUiLang(uiLang || currentUiLang) === "en" ? TRANSLATE_ERRORS_EN : TRANSLATE_ERRORS;
  return { ok: false, error, message: table[error] || table.network };
}

function normalizeLang(lang) {
  return lang === "zh-TW" || lang === "en" ? lang : "zh-CN";
}

function parseGtx(data) {
  if (!Array.isArray(data) || !Array.isArray(data[0])) return null;
  const text = data[0].map((seg) => (Array.isArray(seg) && typeof seg[0] === "string" ? seg[0] : "")).join("");
  if (!text.trim()) return null;
  return { translatedText: text, detectedLang: typeof data[2] === "string" ? data[2] : null };
}

function parseClients5(data) {
  if (!Array.isArray(data) || !data.length) return null;
  const first = data[0];
  if (typeof first === "string") return { translatedText: data.map((x) => (typeof x === "string" ? x : "")).join(""), detectedLang: null };
  if (Array.isArray(first) && typeof first[0] === "string") {
    return {
      translatedText: data.map((x) => (Array.isArray(x) && typeof x[0] === "string" ? x[0] : "")).join(""),
      detectedLang: typeof first[1] === "string" ? first[1] : null,
    };
  }
  return null;
}

async function fetchJson(url) {
  const response = await fetch(url, {
    method: "GET",
    credentials: "omit",
    cache: "no-store",
    signal: AbortSignal.timeout(6000),
    headers: { accept: "application/json,text/plain,*/*" },
  });
  const body = await response.text();
  if (!response.ok) return { ok: false, status: response.status };
  try {
    return { ok: true, data: JSON.parse(body) };
  } catch {
    return { ok: false, status: response.status, parse: true };
  }
}

function safeEncode(s) {
  const clean = String(s || "").replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
  return encodeURIComponent(clean);
}

async function translateText(text, targetLang, uiLang) {
  const tl = normalizeLang(targetLang);
  const key = tl + "\u0000" + text;
  const hit = translateCache.get(key);
  if (hit) {
    translateCache.delete(key);
    translateCache.set(key, hit);
    return { ok: true, ...hit, cached: true };
  }
  const q = safeEncode(text);
  let result = null;
  let sawResponse = false;
  if (Date.now() >= gtxBlockedUntil) {
    try {
      const r = await fetchJson("https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=" + tl + "&dt=t&q=" + q);
      if (r.ok) {
        sawResponse = true;
        result = parseGtx(r.data);
      } else if (r.status === 429 || r.status === 403) {
        gtxBlockedUntil = Date.now() + 2 * 60 * 1000;
      }
    } catch {
      /* 改用备用服务 */
    }
  }
  if (!result) {
    try {
      const r = await fetchJson("https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=" + tl + "&q=" + q);
      if (r.ok) {
        sawResponse = true;
        result = parseClients5(r.data);
      }
    } catch {
      /* 下面报告错误 */
    }
  }
  if (!result) return translateFail(sawResponse ? "parse" : "blocked", uiLang);
  translateCache.set(key, result);
  while (translateCache.size > TRANSLATE_CACHE_MAX) {
    translateCache.delete(translateCache.keys().next().value);
  }
  return { ok: true, ...result };
}

async function handleTranslate(message) {
  const uiLang = resolveUiLang(message);
  const text = typeof message.text === "string" ? message.text.trim() : "";
  if (!text) return translateFail("empty", uiLang);
  try {
    return await translateText(text.slice(0, 5000), message.targetLang, uiLang);
  } catch {
    return translateFail("network", uiLang);
  }
}

// ---- v1.5.0：批量翻译（一次请求翻译多段文字） ----
// translate_a/t 接受多个 q，按顺序返回 [[译文, 来源语言], ...]。时间轴上的多条推文、整支视频的字幕都只要 1 次往返。

function parseBatch(data, count) {
  if (!Array.isArray(data)) return null;
  if (count === 1 && typeof data[0] === "string") return [{ translatedText: data[0], detectedLang: typeof data[1] === "string" ? data[1] : null }];
  if (data.length !== count) return null;
  return data.map((item) => {
    if (typeof item === "string") return { translatedText: item, detectedLang: null };
    if (Array.isArray(item) && typeof item[0] === "string") return { translatedText: item[0], detectedLang: typeof item[1] === "string" ? item[1] : null };
    return null;
  });
}

async function postBatch(endpoint, texts, tl) {
  const body = texts.map((t) => "q=" + safeEncode(t)).join("&");
  const response = await fetch(endpoint + "&sl=auto&tl=" + tl, {
    method: "POST",
    credentials: "omit",
    headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8", accept: "application/json" },
    body,
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) return null;
  try {
    return parseBatch(await response.json(), texts.length);
  } catch {
    return null;
  }
}

const BATCH_ENDPOINTS = [
  "https://translate.googleapis.com/translate_a/t?client=gtx&dt=t",
  "https://clients5.google.com/translate_a/t?client=dict-chrome-ex",
];

// 返回与 texts 等长的数组，每项为 {translatedText, detectedLang} 或 null。
async function translateMany(texts, targetLang) {
  const tl = normalizeLang(targetLang);
  const results = new Array(texts.length).fill(null);
  const todo = [];
  texts.forEach((text, i) => {
    const hit = translateCache.get(tl + "\u0000" + text);
    if (hit) results[i] = hit;
    else if (text && text.trim()) todo.push({ text, i });
  });
  if (!todo.length) return results;
  const groups = chunkTexts(todo.map((x) => x.text));
  await Promise.all(
    groups.map(async (group) => {
      const batch = group.map((g) => g.text);
      let parsed = null;
      for (const endpoint of BATCH_ENDPOINTS) {
        try {
          parsed = await postBatch(endpoint, batch, tl);
        } catch {
          parsed = null;
        }
        if (parsed && parsed.every(Boolean)) break;
      }
      for (let k = 0; k < group.length; k++) {
        const target = todo[group[k].index];
        let r = parsed && parsed[k];
        if (!r || !r.translatedText) {
          const single = await translateText(target.text, tl).catch(() => null);
          r = single && single.ok ? { translatedText: single.translatedText, detectedLang: single.detectedLang } : null;
        }
        if (r) {
          results[target.i] = r;
          translateCache.set(tl + "\u0000" + target.text, r);
        }
      }
    })
  );
  while (translateCache.size > TRANSLATE_CACHE_MAX) translateCache.delete(translateCache.keys().next().value);
  return results;
}

async function handleTranslateBatch(message) {
  const uiLang = resolveUiLang(message);
  const texts = Array.isArray(message.texts) ? message.texts.slice(0, 50).map((t) => String(t || "").slice(0, 5000)) : [];
  if (!texts.length) return translateFail("empty", uiLang);
  try {
    const out = await translateMany(texts, message.targetLang);
    return {
      ok: true,
      results: out.map((r) => (r ? { ok: true, translatedText: r.translatedText, detectedLang: r.detectedLang } : translateFail("blocked", uiLang))),
    };
  } catch {
    return translateFail("network", uiLang);
  }
}

// ---- v1.5.0：视频双语字幕 ----
// 1) 视频自带字幕轨（HLS SUBTITLES / WebVTT）：直接读取，不需要任何设置。
// 2) 没有字幕轨：只下载最小的音轨（32 kbps，1 分钟约 240 KB），送到用户设置的 Whisper 兼容接口转文字。
// 3) 整支视频的字幕一次批量翻译，结果存在本地，再看同一支视频时即时显示。

const ASR_PRESETS = {
  groq: { base: "https://api.groq.com/openai/v1", model: "whisper-large-v3-turbo" },
  openai: { base: "https://api.openai.com/v1", model: "whisper-1" },
};
const SUB_ERRORS = {
  "no-key": "这个视频没有自带字幕轨。请在扩展弹窗「无字幕语音识别」中填入 API Key（Groq 可免费申请）",
  "no-video": "找不到这个视频的音轨",
  "no-speech": "这个视频没有可识别的语音",
  "too-long": "视频超过 60 分钟或音轨过大，暂不支持生成字幕",
  missing: "找不到这条公开推文，可能是非公开或已删除",
  restricted: "此推文为锁推或受年龄限制，无法读取视频",
  "asr-auth": "语音识别 API Key 无效，请在扩展弹窗中重新填写",
  "asr-rate": "语音识别请求太频繁，请稍后再试",
  "asr-fail": "语音识别失败，请稍后再试",
  "asr-perm": "请在扩展弹窗中重新保存语音识别设置并允许访问该接口地址",
  network: "连接失败，请稍后再试",
};
const SUB_ERRORS_EN = {
  "no-key": "This video has no caption track. Add an API key under \"Speech-to-text (ASR)\" in the popup (Groq is free)",
  "no-video": "Couldn't find this video's audio",
  "no-speech": "No speech detected in this video",
  "too-long": "Video is over 60 minutes or audio exceeds the upload limit",
  missing: "Couldn't find this public post (it may be private or deleted)",
  restricted: "This post is protected or age-restricted",
  "asr-auth": "Speech-to-text API key is invalid, please update it in the popup",
  "asr-rate": "Speech-to-text rate limit reached, try again shortly",
  "asr-fail": "Speech-to-text failed, please try again",
  "asr-perm": "Re-save the speech-to-text settings in the popup and allow access to that endpoint",
  network: "Network error, please try again",
};

function subFail(error, uiLang) {
  const table = normalizeUiLang(uiLang || currentUiLang) === "en" ? SUB_ERRORS_EN : SUB_ERRORS;
  return { ok: false, error, message: table[error] || table.network };
}

const SUB_CACHE_PREFIX = "sub:";
const SUB_CACHE_MAX = 150;
const subMemory = new Map();
const subInflight = new Map();

async function subCacheGet(key) {
  if (subMemory.has(key)) return subMemory.get(key);
  try {
    const o = await chrome.storage.local.get(key);
    if (o && o[key]) {
      subMemory.set(key, o[key]);
      return o[key];
    }
  } catch {
    /* ignore */
  }
  return null;
}

async function subCacheSet(key, value) {
  subMemory.set(key, value);
  try {
    const index = (await chrome.storage.local.get({ subIndex: [] })).subIndex || [];
    const next = index.filter((k) => k !== key);
    next.push(key);
    const drop = next.length > SUB_CACHE_MAX ? next.splice(0, next.length - SUB_CACHE_MAX) : [];
    if (drop.length) await chrome.storage.local.remove(drop);
    await chrome.storage.local.set({ [key]: value, subIndex: next });
  } catch {
    /* ignore */
  }
}

async function asrSettings() {
  let s = {};
  try {
    s = await chrome.storage.local.get({ asrProvider: "groq", asrKey: "", asrBase: "", asrModel: "" });
  } catch {
    s = {};
  }
  const provider = s.asrProvider === "openai" || s.asrProvider === "custom" ? s.asrProvider : "groq";
  const preset = ASR_PRESETS[provider] || {};
  const base = String((provider === "custom" ? s.asrBase : preset.base) || "").trim().replace(/\/+$/, "");
  const model = String(s.asrModel || "").trim() || preset.model || "whisper-1";
  const key = String(s.asrKey || "").trim();
  // 自定义（本地 Whisper 服务）可以不填 Key。
  const ready = !!base && (provider === "custom" || !!key);
  return { provider, base, model, key, ready };
}

function videoEntriesOf(data) {
  const list = [];
  const push = (tweet, quoted) => {
    for (const m of (tweet && tweet.mediaDetails) || []) {
      const type = String(m && m.type || "").toLowerCase();
      if (type !== "video" && type !== "animated_gif") continue;
      list.push({ media: m, quoted, variants: (m.video_info && m.video_info.variants) || [] });
    }
  };
  push(data, false);
  push(data && (data.quoted_tweet || data.quoted_status), true);
  if (!list.length && data && data.video && Array.isArray(data.video.variants)) list.push({ media: data.video, quoted: false, variants: data.video.variants });
  return list;
}

function pickVideoEntry(list, mediaId, mediaIndex) {
  if (mediaId) {
    const hit = list.find((e) => e.variants.some((v) => String(v.url || "").includes("/" + mediaId + "/")) || String(e.media.media_url_https || "").includes("/" + mediaId + "/"));
    if (hit) return hit;
  }
  return list[Number.isInteger(mediaIndex) && mediaIndex >= 0 && mediaIndex < list.length ? mediaIndex : 0] || null;
}

async function fetchText(url, ms = 10000) {
  const r = await fetch(url, { credentials: "omit", signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw codedError("network");
  return r.text();
}

async function fetchAllBytes(urls, concurrency = 8) {
  if (!urls || !urls.length) return [];
  const out = new Array(urls.length);
  let next = 0;
  async function worker() {
    while (next < urls.length) {
      const i = next++;
      const r = await fetch(urls[i], { credentials: "omit", signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw codedError("network");
      out[i] = await r.arrayBuffer();
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, worker));
  return out;
}

function isTwimgVideoUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname === "video.twimg.com";
  } catch {
    return false;
  }
}

async function captionsFromTrack(master) {
  if (!master.subtitles.length) return null;
  const track = master.subtitles.find((s) => /^en/.test(s.lang)) || master.subtitles[0];
  if (!isTwimgVideoUrl(track.uri)) return null;
  const playlist = parseMediaPlaylist(await fetchText(track.uri), track.uri);
  let vtt = "";
  if (playlist.segments.length) {
    const parts = await fetchAllBytes(playlist.segments.map((s) => s.uri).filter(isTwimgVideoUrl));
    const dec = new TextDecoder();
    vtt = parts.map((b) => dec.decode(b)).join("\n\n");
  } else {
    vtt = await fetchText(track.uri);
  }
  const cues = parseVtt(vtt);
  return cues.length ? { cues, lang: track.lang || guessLang(cues), source: "track" } : null;
}

async function audioBlobFor(entry, master) {
  if (master && master.audio.length) {
    const track = master.audio[0];
    if (!isTwimgVideoUrl(track.uri)) throw codedError("no-video");
    const playlist = parseMediaPlaylist(await fetchText(track.uri), track.uri);
    if (playlist.duration > 3600) throw codedError("too-long");
    const urls = [playlist.init, ...playlist.segments.map((s) => s.uri)].filter((u) => u && isTwimgVideoUrl(u));
    if (!urls.length) throw codedError("no-video");
    const parts = await fetchAllBytes(urls);
    const blob = new Blob(parts, { type: "audio/mp4" });
    if (blob.size > 24 * 1024 * 1024) throw codedError("too-long");
    return { blob, name: "audio.m4a" };
  }
  // 没有 HLS 时退回最小的 MP4（带音轨）。
  const mp4s = entry.variants.filter((v) => /mp4/i.test(String(v.content_type || v.url)) && isTwimgVideoUrl(v.url)).sort((a, b) => (a.bitrate || 0) - (b.bitrate || 0));
  if (!mp4s.length) throw codedError("no-video");
  const r = await fetch(mp4s[0].url, { credentials: "omit", signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw codedError("network");
  const buf = await r.arrayBuffer();
  if (buf.byteLength > 24 * 1024 * 1024) throw codedError("too-long");
  return { blob: new Blob([buf], { type: "video/mp4" }), name: "video.mp4" };
}

async function transcribe(audio, settings) {
  const form = new FormData();
  form.append("file", audio.blob, audio.name);
  form.append("model", settings.model);
  form.append("response_format", "verbose_json");
  form.append("temperature", "0");
  const headers = {};
  if (settings.key) headers.authorization = "Bearer " + settings.key;
  let r;
  try {
    r = await fetch(settings.base + "/audio/transcriptions", { method: "POST", body: form, headers, credentials: "omit", signal: AbortSignal.timeout(180000) });
  } catch (error) {
    // 自定义地址没有授权时 fetch 会直接失败。
    throw codedError(settings.provider === "custom" ? "asr-perm" : "network");
  }
  if (r.status === 401 || r.status === 403) throw codedError("asr-auth");
  if (r.status === 429) throw codedError("asr-rate");
  if (!r.ok) throw codedError("asr-fail");
  const json = await r.json().catch(() => null);
  if (!json) throw codedError("asr-fail");
  return json;
}

async function buildSubtitles(message) {
  const tweetId = String(message.tweetId || "");
  const mediaId = /^\d{5,25}$/.test(String(message.mediaId || "")) ? String(message.mediaId) : "";
  const data = await loadTweet(tweetId, message.screenName);
  let entry = pickVideoEntry(videoEntriesOf(data), mediaId, Number(message.mediaIndex));
  if (!entry && mediaId) entry = null;
  if (!entry) throw codedError("no-video");
  const hls = entry.variants.find((v) => /mpegurl/i.test(String(v.content_type || "")) || /\.m3u8(\?|$)/i.test(String(v.url || "")));
  let master = null;
  if (hls && isTwimgVideoUrl(hls.url)) {
    try {
      master = parseMasterPlaylist(await fetchText(hls.url), hls.url);
    } catch {
      master = null;
    }
  }
  let result = master ? await captionsFromTrack(master).catch(() => null) : null;
  if (!result) {
    if (message.nativeOnly) throw codedError("no-track");
    const settings = await asrSettings();
    if (!settings.ready) throw codedError("no-key");
    const audio = await audioBlobFor(entry, master);
    const json = await transcribe(audio, settings);
    const cues = cuesFromTranscription(json);
    if (!cues.length) throw codedError("no-speech");
    result = { cues, lang: String(json.language || "") || guessLang(cues), source: "asr" };
  }
  const tl = pairTargetLang(result.lang, message.targetLang);
  const translations = await translateMany(result.cues.map((c) => c.text), tl);
  const cues = result.cues.map((c, i) => ({
    start: Math.round(c.start * 1000) / 1000,
    end: Math.round(c.end * 1000) / 1000,
    text: c.text,
    dst: translations[i] && translations[i].translatedText ? translations[i].translatedText.trim() : "",
  }));
  return { ok: true, cues, sourceLang: result.lang, targetLang: tl, source: result.source, mediaId, at: Date.now() };
}

async function handleSubtitles(message) {
  const tweetId = String(message.tweetId || "");
  if (!/^\d{5,22}$/.test(tweetId)) return subFail("no-video", message.uiLang);
  const lang = normalizeLang(message.targetLang);
  const mediaKey = /^\d{5,25}$/.test(String(message.mediaId || "")) ? String(message.mediaId) : tweetId + "_" + (Number(message.mediaIndex) || 0);
  const key = SUB_CACHE_PREFIX + mediaKey + ":" + lang;
  if (!message.force) {
    const hit = await subCacheGet(key);
    if (hit && hit.ok) return { ...hit, cached: true };
  }
  // 只是查询缓存（自动模式下未设置 Key 时使用）
  if (message.cacheOnly) return subFail("no-key", message.uiLang);
  const inflightKey = key + (message.nativeOnly ? ":native" : "");
  if (subInflight.has(inflightKey)) return subInflight.get(inflightKey);
  const job = buildSubtitles({ ...message, targetLang: lang })
    .then(async (res) => {
      await subCacheSet(key, res);
      return res;
    })
    .catch((error) => subFail((error && error.code) || "network", message.uiLang));
  subInflight.set(inflightKey, job);
  try {
    return await job;
  } finally {
    subInflight.delete(inflightKey);
  }
}

async function handleSubtitleStatus() {
  const s = await asrSettings();
  return { ok: true, ready: s.ready, provider: s.provider };
}

async function handleClearSubtitleCache() {
  subMemory.clear();
  try {
    const index = (await chrome.storage.local.get({ subIndex: [] })).subIndex || [];
    if (index.length) await chrome.storage.local.remove(index);
    await chrome.storage.local.set({ subIndex: [] });
  } catch {
    /* ignore */
  }
  return { ok: true };
}

// ---- 图片：复制原图 / 下载原图 ----
// 只处理 https://pbs.twimg.com/media/... 的图片，并一律改用原图（name=orig）。

const PHOTO_MAX_BYTES = 25 * 1024 * 1024;

function photoFail(error, uiLang) {
  return fail(error, uiLang);
}

function sanitizePathPart(s) {
  return String(s || "").replace(/[\\/:*?"<>|]/g, "_").replace(/\s+/g, " ").trim() || "x";
}

function photoDownloadName(message, norm, index, opts = {}) {
  const given = typeof message.filename === "string" ? message.filename : "";
  const author = sanitizePathPart(String(message.screenName || "x").replace(/[^A-Za-z0-9_]/g, "_")).slice(0, 30) || "x";
  const id = /^\d{1,22}$/.test(String(message.tweetId || "")) ? String(message.tweetId) : "post";
  const n = Number.isInteger(index) && index >= 0 && index < 40 ? index : 0;
  const pad = String(n + 1).padStart(2, "0");
  let leaf;
  if (/^[A-Za-z0-9_.-]{1,120}\.(jpg|png|webp|gif)$/.test(given)) leaf = given;
  else leaf = author + "_" + id + "_photo" + (n + 1) + "." + norm.ext;
  // v1.4.3：多张图自动建子文件夹；单张仍直接落到下载目录。
  if (opts.folder) {
    const folderRoot = opts.uiLang === "en" ? "X-Photos" : "X图片";
    const folder = folderRoot + "/" + author + "_" + id;
    leaf = pad + "." + norm.ext;
    return folder + "/" + leaf;
  }
  return leaf;
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

const PHOTO_CACHE_MAX = 24;
const PHOTO_CACHE_TTL = 60 * 1000;
const photoCache = new Map();
const photoInflight = new Map();

async function handleFetchPhoto(message) {
  const uiLang = resolveUiLang(message);
  const norm = normalizePhotoUrl(typeof message.url === "string" ? message.url : "");
  if (!norm) return photoFail("photo-url", uiLang);
  const hit = photoCache.get(norm.url);
  if (hit && Date.now() - hit.at < PHOTO_CACHE_TTL) {
    photoCache.delete(norm.url);
    photoCache.set(norm.url, hit);
    return hit.res;
  }
  if (photoInflight.has(norm.url)) {
    const shared = await photoInflight.get(norm.url);
    return shared || photoFail("network", uiLang);
  }
  const job = (async () => {
    let response;
    try {
      response = await fetch(norm.url, {
        method: "GET",
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      return photoFail("network", uiLang);
    }
    if (!response.ok) return photoFail("photo-fetch", uiLang);
    const type = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!type.startsWith("image/")) return photoFail("photo-fetch", uiLang);
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > PHOTO_MAX_BYTES) return photoFail("photo-large", uiLang);
    const res = {
      ok: true,
      url: norm.url,
      mime: type,
      dataUrl: `data:${type};base64,${bytesToBase64(new Uint8Array(buffer))}`,
    };
    photoCache.set(norm.url, { at: Date.now(), res });
    while (photoCache.size > PHOTO_CACHE_MAX) photoCache.delete(photoCache.keys().next().value);
    return res;
  })();
  photoInflight.set(norm.url, job);
  try {
    return await job;
  } finally {
    photoInflight.delete(norm.url);
  }
}

async function handleDownloadPhoto(message) {
  const uiLang = resolveUiLang(message);
  const list = Array.isArray(message.photos) ? message.photos : [{ url: message.url, filename: message.filename, index: message.index }];
  if (!list.length || list.length > 40) return photoFail("photo-url", uiLang);
  const useFolder = list.length >= 2 && message.folder !== false;
  const items = [];
  for (const item of list) {
    const norm = normalizePhotoUrl(typeof item?.url === "string" ? item.url : "");
    if (!norm) return photoFail("photo-url", uiLang);
    items.push({
      norm,
      filename: photoDownloadName({ ...message, filename: item.filename }, norm, item.index, { folder: useFolder, uiLang }),
    });
  }
  // v1.4.3：多图下载并发（最多 6 路），不再串行等待。
  const CONCURRENCY = 6;
  const outcomes = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      const item = items[i];
      const started = await safeDownload(item.norm.url, item.filename, uiLang);
      outcomes[i] = { started, filename: item.filename };
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, () => worker()));
  const filenames = [];
  let anyFail = false;
  for (const o of outcomes) {
    if (!o || !o.started || !o.started.ok) {
      anyFail = true;
      continue;
    }
    filenames.push(o.filename);
  }
  if (!filenames.length) return anyFail ? photoFail("network", uiLang) : photoFail("photo-url", uiLang);
  const msg =
    uiLang === "en"
      ? filenames.length > 1
        ? `Downloading ${filenames.length} images${anyFail ? " (some failed)" : ""}`
        : "Downloading original image"
      : filenames.length > 1
        ? "已开始下载 " + filenames.length + " 张原图" + (anyFail ? "，其余失败" : "")
        : "已开始下载原图";
  return {
    ok: true,
    filenames,
    folder: useFolder,
    partial: anyFail,
    message: msg,
  };
}

// ---- 框选截图 ----

const screenshotTabs = new Set();
if (chrome.tabs && chrome.tabs.onRemoved && typeof chrome.tabs.onRemoved.addListener === "function") {
  chrome.tabs.onRemoved.addListener((tabId) => screenshotTabs.delete(tabId));
}

function screenshotFail(uiLang) {
  return fail("screenshot", uiLang);
}

async function activeTabForScreenshot(sender) {
  // 从弹出窗口或快捷键启动时没有标签页，改找当前处于活动状态的标签页。
  if (sender?.tab?.id != null && !String(sender.url || "").startsWith(`chrome-extension://${chrome.runtime.id}/`)) return sender.tab;
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tabs && tabs[0] ? tabs[0] : null;
}

async function startScreenshot(sender, message) {
  const uiLang = resolveUiLang(message);
  try {
    const tab = await activeTabForScreenshot(sender);
    if (!tab || tab.id == null) return screenshotFail(uiLang);
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
    if (!dataUrl) return screenshotFail(uiLang);
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["screenshot.js"] });
    screenshotTabs.add(tab.id);
    while (screenshotTabs.size > 50) screenshotTabs.delete(screenshotTabs.values().next().value);
    await chrome.tabs.sendMessage(tab.id, { type: "xvd-screenshot-show", dataUrl, uiLang }).catch(() => null);
    return { ok: true };
  } catch (error) {
    console.warn("X Helper screenshot failed", error);
    return screenshotFail(uiLang);
  }
}

function screenshotFilename(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `screenshot_${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.png`;
}

async function handleDownloadScreenshot(message, sender) {
  const uiLang = resolveUiLang(message);
  const dataUrl = typeof message.dataUrl === "string" ? message.dataUrl : "";
  if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(dataUrl) || dataUrl.length > 80 * 1024 * 1024) return fail("download", uiLang);
  const filename = screenshotFilename();
  const started = await safeDownload(dataUrl, filename, uiLang);
  if (sender && sender.tab && sender.tab.id != null) screenshotTabs.delete(sender.tab.id);
  if (!started.ok) return started;
  return { ok: true, filename, message: uiLang === "en" ? `Saved ${filename}` : `已保存 ${filename}` };
}

if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener((command, tab) => {
    if (command === "start-screenshot") void startScreenshot(tab ? { tab } : null);
  });
}


// ---- v1.4.2：读取完整推文 / X 文章（公开 FxTwitter 接口），用于补全折叠长推文与文章预览卡 ----

const FX_CACHE_MS = 5 * 60 * 1000;
const fxCache = new Map();

function articleHasBlocks(article) {
  return !!(article && article.content && Array.isArray(article.content.blocks) && article.content.blocks.length);
}

async function fetchFxTweet(id, screenName) {
  const hit = fxCache.get(id);
  if (hit && Date.now() - hit.at < FX_CACHE_MS) return hit.tweet;
  if (fxInflight.has(id)) return fxInflight.get(id);
  const job = fetchFxTweetUncached(id, screenName);
  fxInflight.set(id, job);
  try {
    return await job;
  } finally {
    fxInflight.delete(id);
  }
}

const fxInflight = new Map();

async function fetchFxTweetUncached(id, screenName) {
  const stored = await sessionGet("fx:" + id);
  if (stored && stored.tweet && Date.now() - stored.at < FX_CACHE_MS) {
    fxCache.set(id, stored);
    return stored.tweet;
  }
  const urls = ["https://api.fxtwitter.com/i/status/" + id];
  if (screenName && /^[A-Za-z0-9_]{1,15}$/.test(screenName) && screenName !== "i") urls.push("https://api.fxtwitter.com/" + screenName + "/status/" + id);
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    try {
      const response = await fetch(url, {
        method: "GET",
        credentials: "omit",
        cache: "no-store",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(9000),
      });
      if (!response.ok) {
        // 只有 400/404 才尝试带用户名路径，避免网络慢或 5xx 时再白等一轮超时。
        if (response.status !== 400 && response.status !== 404) break;
        continue;
      }
      const data = await response.json();
      if (data && data.tweet && typeof data.tweet === "object") {
        const entry = { at: Date.now(), tweet: data.tweet };
        fxCache.set(id, entry);
        while (fxCache.size > 50) fxCache.delete(fxCache.keys().next().value);
        sessionSet("fx:" + id, entry);
        return data.tweet;
      }
    } catch {
      // 超时或断网直接结束，不重复再等 4.5s
      break;
    }
  }
  return null;
}

async function handleFetchFullPost(message) {
  const id = String(message.tweetId || "");
  if (!/^\d{5,22}$/.test(id)) return { ok: false, error: "bad-id" };
  const tweet = await fetchFxTweet(id, typeof message.screenName === "string" ? message.screenName : "");
  if (!tweet) return { ok: false, error: "missing" };
  // 引用的 X 文章若没有正文 blocks，再读取被引用的文章推文。
  const quote = tweet.quote;
  if (quote && quote.article && !articleHasBlocks(quote.article) && /^\d{5,22}$/.test(String(quote.id || ""))) {
    const full = await fetchFxTweet(String(quote.id), quote.author && quote.author.screen_name);
    if (full && articleHasBlocks(full.article)) quote.article = full.article;
  }
  return { ok: true, tweet };
}

const HANDLERS = {
  "xvd-download": handleDownload,
  "xvd-variants": handleVariants,
  "xvd-download-variant": handleVariantDownload,
  "xvd-translate": handleTranslate,
  "xvd-translate-batch": handleTranslateBatch,
  "xvd-subtitles": handleSubtitles,
  "xvd-subtitle-status": handleSubtitleStatus,
  "xvd-clear-sub-cache": handleClearSubtitleCache,
  "xvd-open-options": async () => {
    try {
      await chrome.runtime.openOptionsPage();
      return { ok: true };
    } catch {
      return { ok: false };
    }
  },
  "xvd-fetch-photo": handleFetchPhoto,
  "xvd-download-photo": handleDownloadPhoto,
  "xvd-start-screenshot": (message, sender) => startScreenshot(sender, message),
  "xvd-download-screenshot": handleDownloadScreenshot,
  "fetch-full-post": handleFetchFullPost,
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const type = message && typeof message.type === "string" ? message.type : "";
  const handler = type && Object.prototype.hasOwnProperty.call(HANDLERS, type) ? HANDLERS[type] : null;
  if (!handler) return;
  const uiLang = resolveUiLang(message);
  const allowedShotTab =
    type === "xvd-download-screenshot" &&
    sender &&
    sender.id === chrome.runtime.id &&
    sender.tab &&
    screenshotTabs.has(sender.tab.id);
  if (!allowedSender(sender) && !allowedShotTab) {
    sendResponse(fail("network", uiLang));
    return;
  }
  handler(message, sender).then(sendResponse, () => sendResponse(fail("network", uiLang)));
  return true;
});
