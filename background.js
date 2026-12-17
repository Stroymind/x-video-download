// 背景服務：只在使用者打開分享選單、按下「下載影片」或選擇清晰度時，向 X 的公開介面讀取影片網址，
// 再用瀏覽器自己的下載功能存檔。不讀 cookie，也不把資料送到其他網站。

import { pickDownload, listVariants, findVariant, listPhotos, normalizePhotoUrl, describeVideoFailure } from "./lib/media.js";

const SYNDICATION_TOKEN = "4";
const CACHE_MS = 5 * 60 * 1000;
const cache = new Map();

const MESSAGES = {
  "bad-id": "這則貼文的編號不正確",
  missing: "找不到這則公開貼文。它可能是非公開、已刪除，或編號不對",
  http: "讀不到這則公開貼文。請稍後再試",
  parse: "X 回傳的資料無法讀取",
  "no-quote": "找不到引用貼文的影片",
  "no-video": "這則貼文沒有可下載的公開影片",
  "no-mp4": "這支影片沒有可直接儲存的 MP4",
  "bad-index": "找不到這一支影片",
  network: "連線失敗，請稍後再試",
  download: "瀏覽器無法開始下載",
  empty: "讀不到這則貼文的資料",
  "bad-url": "這個清晰度不屬於這則貼文，請重新打開選單",
  restricted: "此貼文為鎖推或受年齡限制，無法透過公開介面讀取影片",
  "hls-only": "這支影片只提供 HLS 串流（沒有可直接儲存的 MP4），目前無法下載",
  "external-or-article": "這則貼文的影片是外部嵌入或 X 文章內的影片，無法直接下載",
  "photo-url": "這個圖片網址不是 X 的貼文圖片",
  "photo-fetch": "讀取原圖失敗，請稍後再試",
  "photo-large": "這張原圖太大，無法複製，請改用「下載圖片」",
  screenshot: "無法截圖：這個頁面不允許擴充功能截圖（例如 chrome:// 或 Chrome 線上應用程式商店）",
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
      message: `已開始下載 ${picked.filename}`,
    };
  } catch (error) {
    console.error("X 影片下載：無法開始下載", error);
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
    console.error("X 影片下載：無法開始下載", error);
    return fail("download");
  }
}

// 列出貼文所有影片的所有清晰度。引用貼文只有編號時，再讀一次引用貼文。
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
        title: video.title.startsWith("引用貼文") ? video.title : `引用貼文 · ${video.title}`,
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

// 下載使用者在清晰度清單裡選的那一個。網址必須是這則貼文列出的其中一個 MP4。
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
    message: `已開始下載 ${option.filename}`,
  };
}


// ---- 中英對照翻譯 ----
// 先用 translate.googleapis.com；若被限制（例如回傳 429 驗證頁），改用 Chrome 內建翻譯使用的 clients5.google.com。
const TRANSLATE_CACHE_MAX = 500;
const translateCache = new Map();
const TRANSLATE_ERRORS = {
  empty: "沒有可翻譯的文字",
  network: "翻譯服務連線失敗，請稍後再試",
  blocked: "翻譯服務暫時無法使用，請稍後再試",
  parse: "翻譯結果無法讀取",
};

function translateFail(error) {
  return { ok: false, error, message: TRANSLATE_ERRORS[error] || TRANSLATE_ERRORS.network };
}

function normalizeLang(lang) {
  return lang === "zh-TW" ? "zh-TW" : "zh-CN";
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
    /* 改用備用服務 */
  }
  if (!result) {
    try {
      const r = await fetchJson("https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=" + tl + "&q=" + q);
      if (r.ok) {
        sawResponse = true;
        result = parseClients5(r.data);
      }
    } catch {
      /* 下面回報錯誤 */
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

// ---- 圖片：複製原圖 / 下載原圖 ----
// 只處理 https://pbs.twimg.com/media/... 的圖片，並一律改用原圖（name=orig）。

const PHOTO_MAX_BYTES = 25 * 1024 * 1024;

function photoFail(error) {
  return { ok: false, error, message: MESSAGES[error] || MESSAGES.network };
}

function photoDownloadName(message, norm, index) {
  const given = typeof message.filename === "string" ? message.filename : "";
  if (/^[A-Za-z0-9_.-]{1,120}\.(jpg|png|webp|gif)$/.test(given)) return given;
  const author = String(message.screenName || "x").replace(/[^A-Za-z0-9_]/g, "_").slice(0, 30) || "x";
  const id = /^\d{1,22}$/.test(String(message.tweetId || "")) ? String(message.tweetId) : "post";
  const n = Number.isInteger(index) && index >= 0 && index < 20 ? index : 0;
  return `${author}_${id}_photo${n + 1}.${norm.ext}`;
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
  if (!list.length || list.length > 10) return photoFail("photo-url");
  const items = [];
  for (const item of list) {
    const norm = normalizePhotoUrl(typeof item?.url === "string" ? item.url : "");
    if (!norm) return photoFail("photo-url");
    items.push({ norm, filename: photoDownloadName({ ...message, filename: item.filename }, norm, item.index) });
  }
  const filenames = [];
  for (const item of items) {
    const started = await safeDownload(item.norm.url, item.filename);
    if (!started.ok) return filenames.length ? { ok: true, partial: true, filenames, message: `已開始下載 ${filenames.length} 張原圖，其餘失敗` } : started;
    filenames.push(item.filename);
  }
  return {
    ok: true,
    filenames,
    message: filenames.length > 1 ? `已開始下載 ${filenames.length} 張原圖` : "已開始下載原圖",
  };
}

// ---- 框選截圖 ----

function screenshotFail() {
  return { ok: false, error: "screenshot", message: MESSAGES.screenshot };
}

async function activeTabForScreenshot(sender) {
  // 從彈出視窗或快捷鍵啟動時沒有分頁，改找目前作用中的分頁。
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
    console.warn("框選截圖：無法開始", error);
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
  return { ok: true, filename, message: `已儲存 ${filename}` };
}

if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener((command, tab) => {
    if (command === "start-screenshot") void startScreenshot(tab ? { tab } : null);
  });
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
