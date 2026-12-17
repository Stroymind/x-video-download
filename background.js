// 后台服务：只在用户打开分享菜单、按下「下载视频」或选择清晰度时，向 X 的公开界面读取视频网址，
// 再用浏览器自己的下载功能保存文件。不读 cookie，也不把数据送到其他网站。

import { pickDownload, listVariants, findVariant, listPhotos, normalizePhotoUrl, describeVideoFailure } from "./lib/media.js";

const SYNDICATION_TOKEN = "4";
const CACHE_MS = 5 * 60 * 1000;
const cache = new Map();

const MESSAGES = {
  "bad-id": "这条推文的编号不正确",
  missing: "找不到这条公开推文。它可能是非公开、已删除，或编号不对",
  http: "读不到这条公开推文。请稍后再试",
  parse: "X 返回的数据无法读取",
  "no-quote": "找不到引用推文的视频",
  "no-video": "这条推文没有可下载的公开视频",
  "no-mp4": "这支视频没有可直接保存的 MP4",
  "bad-index": "找不到这个视频",
  network: "连接失败，请稍后再试",
  download: "浏览器无法开始下载",
  empty: "读不到这条推文的数据",
  "bad-url": "这个清晰度不属于这条推文，请重新打开菜单",
  restricted: "此推文为锁推或受年龄限制，无法通过公开界面读取视频",
  "hls-only": "这支视频只提供 HLS 流（没有可直接保存的 MP4），当前无法下载",
  "external-or-article": "这条推文的视频是外部嵌入或 X 文章内的视频，无法直接下载",
  "photo-url": "这个图片网址不是 X 的推文图片",
  "photo-fetch": "读取原图失败，请稍后再试",
  "photo-large": "这张原图太大，无法复制，请改用「下载图片」",
  screenshot: "无法截图：这个页面不允许扩展程序截图（例如 chrome:// 或 Chrome 线上应用程序商店）",
};

function fail(error) {
  return { ok: false, error, message: MESSAGES[error] || MESSAGES.network };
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

async function loadTweet(id) {
  if (!/^\d{5,22}$/.test(id)) {
    const error = new Error("bad-id");
    error.code = "bad-id";
    throw error;
  }
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;

  const url = `https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=${SYNDICATION_TOKEN}`;
  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      redirect: "follow",
      signal: AbortSignal.timeout(15000),
      headers: { accept: "application/json" },
    });
  } catch {
    const error = new Error("network");
    error.code = "network";
    throw error;
  }

  if (response.status === 404) {
    const error = new Error("missing");
    error.code = "missing";
    throw error;
  }
  const type = response.headers.get("content-type") || "";
  if (!response.ok || !type.includes("json")) {
    const error = new Error("http");
    error.code = "http";
    throw error;
  }
  let data;
  try {
    data = await response.json();
  } catch {
    const error = new Error("parse");
    error.code = "parse";
    throw error;
  }
  cache.set(id, { at: Date.now(), data });
  return data;
}

async function choose(tweetId, message) {
  const data = await loadTweet(tweetId);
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
  const tweetId = String(message.tweetId || "");
  const mediaIndex = Number(message.mediaIndex);
  if (!Number.isInteger(mediaIndex) || mediaIndex < 0 || mediaIndex > 9) return fail("bad-index");

  let picked;
  try {
    picked = await choose(tweetId, { ...message, mediaIndex });
  } catch (error) {
    return fail(error.code || "network");
  }
  if (!picked.ok) return fail(picked.error || "no-video");

  try {
    const downloadId = await chrome.downloads.download({
      url: picked.url,
      filename: picked.filename,
      saveAs: false,
      conflictAction: "uniquify",
    });
    if (!downloadId && downloadId !== 0) return fail("download");
    return {
      ok: true,
      filename: picked.filename,
      url: picked.url,
      width: picked.width,
      height: picked.height,
      bitrate: picked.bitrate,
      downloadId,
      message: `已开始下载 ${picked.filename}`,
    };
  } catch (error) {
    console.error("X 视频下载：无法开始下载", error);
    return fail("download");
  }
}

async function safeDownload(url, filename) {
  try {
    const downloadId = await chrome.downloads.download({
      url,
      filename,
      saveAs: false,
      conflictAction: "uniquify",
    });
    if (!downloadId && downloadId !== 0) return fail("download");
    return { ok: true, downloadId };
  } catch (error) {
    console.error("X 视频下载：无法开始下载", error);
    return fail("download");
  }
}

// 列出推文所有视频的所有清晰度。引用推文只有编号时，再读一次引用推文。
async function listForTweet(tweetId, message) {
  const data = await loadTweet(tweetId);
  const options = { fallbackScreenName: message.screenName, fallbackTweetId: tweetId };
  let listed = listVariants(data, options);
  if (!listed.ok && listed.error === "fetch-quote" && listed.quoteId) {
    const quoted = await loadTweet(listed.quoteId);
    const inner = listVariants(quoted, { fallbackTweetId: listed.quoteId });
    if (!inner.ok) return inner;
    listed = {
      ok: true,
      videos: inner.videos.map((video) => ({
        ...video,
        quoted: true,
        title: video.title.startsWith("引用推文") ? video.title : `引用推文 · ${video.title}`,
      })),
    };
  }
  return listed;
}

async function handleVariants(message) {
  const tweetId = String(message.tweetId || "");
  let data = null;
  let listed;
  try {
    data = await loadTweet(tweetId);
    listed = await listForTweet(tweetId, message);
  } catch (error) {
    const code = error.code || "network";
    return fail(code === "missing" ? "restricted" : code);
  }
  let photos = [];
  try {
    photos = listPhotos(data, { fallbackScreenName: message.screenName, fallbackTweetId: tweetId }).photos || [];
  } catch {
    photos = [];
  }
  if (!listed.ok) {
    const reason = describeVideoFailure(data, listed.error || "no-video");
    return { ...fail(reason), photos };
  }
  return { ok: true, videos: listed.videos, photos };
}

// 下载用户在清晰度列表里选的那一个。网址必须是这条推文列出的其中一个 MP4。
async function handleVariantDownload(message) {
  const tweetId = String(message.tweetId || "");
  const url = typeof message.url === "string" ? message.url : "";
  if (!url) return fail("bad-url");
  let listed;
  try {
    listed = await listForTweet(tweetId, message);
  } catch (error) {
    return fail(error.code || "network");
  }
  if (!listed.ok) return fail(listed.error || "no-video");
  const option = findVariant(listed, url);
  if (!option) return fail("bad-url");

  const started = await safeDownload(option.url, option.filename);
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
    message: `已开始下载 ${option.filename}`,
  };
}


// ---- 中英对照翻译 ----
// 先用 translate.googleapis.com；若被限制（例如返回 429 验证页），改用 Chrome 内置翻译使用的 clients5.google.com。
const TRANSLATE_CACHE_MAX = 500;
const translateCache = new Map();
const TRANSLATE_ERRORS = {
  empty: "没有可翻译的文字",
  network: "翻译服务连接失败，请稍后再试",
  blocked: "翻译服务暂时无法使用，请稍后再试",
  parse: "翻译结果无法读取",
};

function translateFail(error) {
  return { ok: false, error, message: TRANSLATE_ERRORS[error] || TRANSLATE_ERRORS.network };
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
    signal: AbortSignal.timeout(15000),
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

async function translateText(text, targetLang) {
  const tl = normalizeLang(targetLang);
  const key = tl + "\u0000" + text;
  const hit = translateCache.get(key);
  if (hit) {
    translateCache.delete(key);
    translateCache.set(key, hit);
    return { ok: true, ...hit, cached: true };
  }
  const q = encodeURIComponent(text);
  let result = null;
  let sawResponse = false;
  try {
    const r = await fetchJson("https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=" + tl + "&dt=t&q=" + q);
    if (r.ok) {
      sawResponse = true;
      result = parseGtx(r.data);
    }
  } catch {
    /* 改用备用服务 */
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
  if (!result) return translateFail(sawResponse ? "parse" : "blocked");
  translateCache.set(key, result);
  while (translateCache.size > TRANSLATE_CACHE_MAX) {
    translateCache.delete(translateCache.keys().next().value);
  }
  return { ok: true, ...result };
}

async function handleTranslate(message) {
  const text = typeof message.text === "string" ? message.text.trim() : "";
  if (!text) return translateFail("empty");
  try {
    return await translateText(text.slice(0, 5000), message.targetLang);
  } catch {
    return translateFail("network");
  }
}

// ---- 图片：复制原图 / 下载原图 ----
// 只处理 https://pbs.twimg.com/media/... 的图片，并一律改用原图（name=orig）。

const PHOTO_MAX_BYTES = 25 * 1024 * 1024;

function photoFail(error) {
  return { ok: false, error, message: MESSAGES[error] || MESSAGES.network };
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

async function handleFetchPhoto(message) {
  const norm = normalizePhotoUrl(typeof message.url === "string" ? message.url : "");
  if (!norm) return photoFail("photo-url");
  let response;
  try {
    response = await fetch(norm.url, {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    return photoFail("network");
  }
  if (!response.ok) return photoFail("photo-fetch");
  const type = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!type.startsWith("image/")) return photoFail("photo-fetch");
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > PHOTO_MAX_BYTES) return photoFail("photo-large");
  return {
    ok: true,
    url: norm.url,
    mime: type,
    dataUrl: `data:${type};base64,${bytesToBase64(new Uint8Array(buffer))}`,
  };
}

async function handleDownloadPhoto(message) {
  const list = Array.isArray(message.photos) ? message.photos : [{ url: message.url, filename: message.filename, index: message.index }];
  if (!list.length || list.length > 40) return photoFail("photo-url");
  const useFolder = list.length >= 2 && message.folder !== false;
  const uiLang = message.uiLang === "en" ? "en" : "zh";
  const items = [];
  for (const item of list) {
    const norm = normalizePhotoUrl(typeof item?.url === "string" ? item.url : "");
    if (!norm) return photoFail("photo-url");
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
      const started = await safeDownload(item.norm.url, item.filename);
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
  if (!filenames.length) return anyFail ? photoFail("network") : photoFail("photo-url");
  return {
    ok: true,
    filenames,
    folder: useFolder,
    partial: anyFail,
    message: filenames.length > 1 ? "已开始下载 " + filenames.length + " 张原图" + (anyFail ? "，其余失败" : "") : "已开始下载原图",
  };
}

// ---- 框选截图 ----

function screenshotFail() {
  return { ok: false, error: "screenshot", message: MESSAGES.screenshot };
}

async function activeTabForScreenshot(sender) {
  // 从弹出窗口或快捷键启动时没有标签页，改找当前处于活动状态的标签页。
  if (sender?.tab?.id != null && !String(sender.url || "").startsWith(`chrome-extension://${chrome.runtime.id}/`)) return sender.tab;
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tabs && tabs[0] ? tabs[0] : null;
}

async function startScreenshot(sender) {
  try {
    const tab = await activeTabForScreenshot(sender);
    if (!tab || tab.id == null) return screenshotFail();
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
    if (!dataUrl) return screenshotFail();
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["screenshot.js"] });
    await chrome.tabs.sendMessage(tab.id, { type: "xvd-screenshot-show", dataUrl }).catch(() => null);
    return { ok: true };
  } catch (error) {
    console.warn("框选截图：无法开始", error);
    return screenshotFail();
  }
}

function screenshotFilename(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `screenshot_${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.png`;
}

async function handleDownloadScreenshot(message) {
  const dataUrl = typeof message.dataUrl === "string" ? message.dataUrl : "";
  if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(dataUrl) || dataUrl.length > 80 * 1024 * 1024) return fail("download");
  const filename = screenshotFilename();
  const started = await safeDownload(dataUrl, filename);
  if (!started.ok) return started;
  return { ok: true, filename, message: `已保存 ${filename}` };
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
  const urls = ["https://api.fxtwitter.com/i/status/" + id];
  if (screenName && /^[A-Za-z0-9_]{1,15}$/.test(screenName) && screenName !== "i") urls.push("https://api.fxtwitter.com/" + screenName + "/status/" + id);
  for (const url of urls) {
    try {
      const response = await fetch(url, {
        method: "GET",
        credentials: "omit",
        cache: "no-store",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) continue;
      const data = await response.json();
      if (data && data.tweet && typeof data.tweet === "object") {
        fxCache.set(id, { at: Date.now(), tweet: data.tweet });
        while (fxCache.size > 50) fxCache.delete(fxCache.keys().next().value);
        return data.tweet;
      }
    } catch {
      /* 尝试下一个地址 */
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
  "xvd-fetch-photo": handleFetchPhoto,
  "xvd-download-photo": handleDownloadPhoto,
  "xvd-start-screenshot": (message, sender) => startScreenshot(sender),
  "xvd-download-screenshot": handleDownloadScreenshot,
  "fetch-full-post": handleFetchFullPost,
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = message && typeof message.type === "string" ? HANDLERS[message.type] : null;
  if (!handler) return;
  if (!allowedSender(sender)) {
    sendResponse(fail("network"));
    return;
  }
  handler(message, sender).then(sendResponse, () => sendResponse(fail("network")));
  return true;
});
