// 從 X 公開貼文資料挑出最高畫質的 MP4、列出所有可選清晰度，並組成下載檔名。
// 這個檔案不連網，也不讀取帳號或 cookie。

const STATUS_RE = /^\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d+)/;
const SIZE_RE = /\/(\d{2,5})x(\d{2,5})(?:\/|$)/;
const ILLEGAL_FILENAME = /[\\/:*?"<>|\u0000-\u001f]/g;

export function parseStatusHref(href, base = "https://x.com") {
  if (!href || typeof href !== "string") return null;
  let url;
  try {
    url = new URL(href.trim(), base);
  } catch {
    return null;
  }
  const match = url.pathname.match(STATUS_RE);
  if (!match) return null;
  return { screenName: match[1], id: match[2] };
}

function asTweet(node) {
  if (!node || typeof node !== "object") return null;
  if (node.tweet && typeof node.tweet === "object") return asTweet(node.tweet);
  if (node.result && typeof node.result === "object" && node.result !== node) return asTweet(node.result);
  return node;
}

function variantUrl(variant) {
  if (!variant || typeof variant !== "object") return "";
  return String(variant.url || variant.src || "");
}

function variantType(variant) {
  return String(variant.content_type || variant.type || "").toLowerCase();
}

// 只接受 video.twimg.com 上的 https MP4，避免貼文頁面把下載指到別的網站。
export function mp4Candidates(variants) {
  if (!Array.isArray(variants)) return [];
  const candidates = [];
  for (const variant of variants) {
    const rawUrl = variantUrl(variant);
    const type = variantType(variant);
    if (!rawUrl) continue;
    if (type.includes("mpegurl") || /\.m3u8(\?|$)/i.test(rawUrl)) continue;
    const isMp4 = type.includes("mp4") || /\.mp4(\?|$)/i.test(rawUrl);
    if (!isMp4) continue;
    let url;
    try {
      url = new URL(rawUrl);
    } catch {
      continue;
    }
    if (url.protocol !== "https:" || url.hostname !== "video.twimg.com") continue;
    if (url.username || url.password || url.port) continue;
    const size = url.pathname.match(SIZE_RE);
    const width = size ? Number(size[1]) : 0;
    const height = size ? Number(size[2]) : 0;
    const bitrate = Number(variant.bitrate) || 0;
    candidates.push({
      url: url.toString(),
      bitrate,
      width,
      height,
      pixels: width * height,
    });
  }
  return candidates;
}

export function bestMp4(variants) {
  const candidates = mp4Candidates(variants);
  candidates.sort((a, b) => b.bitrate - a.bitrate || b.pixels - a.pixels || b.width - a.width);
  return candidates[0] || null;
}

function mediaVariants(media) {
  if (!media || typeof media !== "object") return [];
  if (media.video_info && Array.isArray(media.video_info.variants)) return media.video_info.variants;
  if (Array.isArray(media.variants)) return media.variants;
  return [];
}

function isVideoMedia(media) {
  const type = String(media?.type || "").toLowerCase();
  if (type === "video" || type === "animated_gif") return true;
  return mediaVariants(media).length > 0 && type !== "photo";
}

// 一則貼文裡可下載的影片（含類型），順序與 mediaDetails 相同。
export function videoMediaEntries(tweet) {
  const entry = asTweet(tweet);
  if (!entry) return [];
  const details = Array.isArray(entry.mediaDetails) ? entry.mediaDetails.filter(isVideoMedia) : [];
  if (details.length) {
    const topVariants =
      entry.video && Array.isArray(entry.video.variants) && entry.video.variants.length ? entry.video.variants : [];
    return details.map((media, index) => {
      let variants = mediaVariants(media);
      // mediaDetails 裡的影片沒有 variants 時，若只有一支影片，改用頂層 video.variants。
      if (!variants.length && details.length === 1 && index === 0 && topVariants.length) variants = topVariants;
      return {
        type: String(media?.type || "").toLowerCase() === "animated_gif" ? "animated_gif" : "video",
        variants,
        original: media?.original_info || null,
      };
    });
  }
  if (entry.video && Array.isArray(entry.video.variants) && entry.video.variants.length) {
    return [{ type: "video", variants: entry.video.variants, original: null }];
  }
  return [];
}

// 一則貼文裡可下載的影片，順序與 mediaDetails 相同。
export function videoVariantLists(tweet) {
  return videoMediaEntries(tweet).map((media) => media.variants);
}

function quotedTweet(root) {
  return (
    asTweet(root.quoted_tweet) ||
    asTweet(root.quoted_status) ||
    asTweet(root.quoted_status_result) ||
    null
  );
}

function screenNameOf(tweet, fallback) {
  const user = tweet?.user || {};
  const name = user.screen_name || user.screenName || fallback || "";
  return String(name);
}

function tweetIdOf(tweet, fallback) {
  const id = tweet?.id_str || tweet?.id || fallback || "";
  return String(id);
}

export function sanitizeToken(value, fallback) {
  const cleaned = String(value || "")
    .replace(ILLEGAL_FILENAME, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_.]+|[_.]+$/g, "")
    .slice(0, 60);
  return cleaned || fallback;
}

export function buildFilename({ screenName, tweetId, width, height, index, count }) {
  const author = sanitizeToken(screenName, "x");
  const id = sanitizeToken(tweetId, "post");
  const part = count > 1 ? `_${index + 1}` : "";
  const resolution = width && height ? `_${width}x${height}` : "";
  return `${author}_${id}${part}${resolution}.mp4`;
}

// quoted 為 true 時，下載引用貼文的影片，而不是外層貼文。
// 回傳 ok:false 時，error 可能是 fetch-quote（只有引用編號，要再讀一次）。
export function pickDownload(payload, options = {}) {
  const root = asTweet(payload);
  if (!root) return { ok: false, error: "empty" };

  const mediaIndex = Number.isInteger(options.mediaIndex) ? options.mediaIndex : 0;
  let tweet = root;

  if (options.quoted === true) {
    const quoted = quotedTweet(root);
    const quotedId = quoted?.id_str || root.quoted_status_id_str || root.quoted_status_id || "";
    if (quoted && videoVariantLists(quoted).length) {
      tweet = quoted;
    } else if (quotedId && String(quotedId) !== String(root.id_str || "")) {
      return { ok: false, error: "fetch-quote", quoteId: String(quotedId) };
    } else if (!quoted) {
      return { ok: false, error: "no-quote" };
    } else {
      tweet = quoted;
    }
  }

  const lists = videoVariantLists(tweet);
  if (!lists.length) return { ok: false, error: "no-video" };
  if (mediaIndex < 0 || mediaIndex >= lists.length) {
    return { ok: false, error: "bad-index", count: lists.length };
  }

  const best = bestMp4(lists[mediaIndex]);
  if (!best) return { ok: false, error: "no-mp4", count: lists.length };

  const screenName = screenNameOf(tweet, options.fallbackScreenName);
  const tweetId = tweetIdOf(tweet, options.fallbackTweetId);
  return {
    ok: true,
    ...best,
    screenName,
    tweetId,
    index: mediaIndex,
    count: lists.length,
    filename: buildFilename({
      screenName,
      tweetId,
      width: best.width,
      height: best.height,
      index: mediaIndex,
      count: lists.length,
    }),
  };
}

// ---------- 清晰度清單（分享選單裡的「下載影片」使用） ----------

// 依較短邊標示清晰度：1920x1080、1080x1920 都是 1080p；480x270 是 270p。
export function qualityLabel(width, height) {
  const short = Math.min(Number(width) || 0, Number(height) || 0);
  return short > 0 ? `${short}p` : "";
}

export function formatBitrate(bitrate) {
  const value = Number(bitrate) || 0;
  if (value <= 0) return "";
  if (value >= 1000000) return `${(value / 1000000).toFixed(1)} Mbps`;
  return `${Math.round(value / 1000)} kbps`;
}

// 列出一支影片所有可下載的 MP4：去重、由高到低排序，並附上清晰度標籤與檔名。
export function listMp4Options(variants, naming = {}) {
  const seen = new Set();
  const list = [];
  for (const variant of Array.isArray(variants) ? variants : []) {
    const [candidate] = mp4Candidates([variant]);
    if (!candidate) continue;
    const key = candidate.url.split("?")[0];
    if (seen.has(key)) continue;
    seen.add(key);
    let { width, height } = candidate;
    const vw = Number(variant?.width) || 0;
    const vh = Number(variant?.height) || 0;
    if ((!width || !height) && vw && vh) {
      width = vw;
      height = vh;
    }
    list.push({ ...candidate, width, height, pixels: width * height });
  }
  if (naming.original && list.length === 1 && (!list[0].width || !list[0].height)) {
    const w = Number(naming.original.width) || 0;
    const h = Number(naming.original.height) || 0;
    if (w && h) Object.assign(list[0], { width: w, height: h, pixels: w * h });
  }
  list.sort((a, b) => b.pixels - a.pixels || b.bitrate - a.bitrate || b.height - a.height);
  const gif = naming.kind === "animated_gif";
  return list.map((item, rank) => {
    const quality = qualityLabel(item.width, item.height);
    const suffix = gif ? `GIF${quality ? `_${quality}` : ""}` : quality;
    const base = buildFilename({
      screenName: naming.screenName,
      tweetId: naming.tweetId,
      width: 0,
      height: 0,
      index: naming.index || 0,
      count: naming.count || 1,
    }).replace(/\.mp4$/, "");
    return {
      url: item.url,
      width: item.width,
      height: item.height,
      bitrate: item.bitrate,
      quality,
      resolution: item.width && item.height ? `${item.width}×${item.height}` : "",
      bitrateText: formatBitrate(item.bitrate),
      label: gif ? `GIF · MP4${quality ? ` · ${quality}` : ""}` : quality || "MP4",
      best: rank === 0,
      filename: `${base}${suffix ? `_${suffix}` : ""}.mp4`,
    };
  });
}

function quoteIdOf(root) {
  const quoted = quotedTweet(root);
  return String(quoted?.id_str || root.quoted_status_id_str || root.quoted_status_id || "");
}

// 回傳貼文（含引用貼文）所有影片的清晰度清單。
// 外層貼文沒有影片、但引用了有影片的貼文時，改列出引用貼文的影片。
// 引用貼文只有編號、資料不完整時，回傳 fetch-quote，由背景程式再讀一次。
export function listVariants(payload, options = {}) {
  const root = asTweet(payload);
  if (!root) return { ok: false, error: "empty" };

  const groups = [];
  const own = videoMediaEntries(root);
  own.forEach((media, index) => groups.push({ media, index, count: own.length, tweet: root, quoted: false }));

  const quoted = quotedTweet(root);
  const quotedMedia = quoted ? videoMediaEntries(quoted) : [];
  if (!own.length && !quotedMedia.length) {
    const quoteId = quoteIdOf(root);
    if (quoteId && quoteId !== String(root.id_str || "")) {
      return { ok: false, error: "fetch-quote", quoteId };
    }
  }
  quotedMedia.forEach((media, index) =>
    groups.push({ media, index, count: quotedMedia.length, tweet: quoted, quoted: true })
  );

  if (!groups.length) return { ok: false, error: "no-video" };

  const videos = [];
  let anyOption = false;
  groups.forEach((group, order) => {
    const screenName = screenNameOf(group.tweet, group.quoted ? "" : options.fallbackScreenName);
    const tweetId = tweetIdOf(group.tweet, group.quoted ? "" : options.fallbackTweetId);
    const opts = listMp4Options(group.media.variants, {
      kind: group.media.type,
      original: group.media.original,
      screenName,
      tweetId,
      index: group.index,
      count: group.count,
    });
    if (opts.length) anyOption = true;
    const gif = group.media.type === "animated_gif";
    let title = gif ? "GIF" : "影片";
    if (group.count > 1) title += ` ${group.index + 1}`;
    if (group.quoted) title = `引用貼文 · ${title}`;
    videos.push({
      key: `${group.quoted ? "q" : "o"}${group.index}`,
      order,
      kind: group.media.type,
      quoted: group.quoted,
      title,
      screenName,
      tweetId,
      options: opts,
    });
  });

  if (!anyOption) return { ok: false, error: "no-mp4" };
  return { ok: true, videos };
}

// 確認使用者選的網址確實是這則貼文列出的其中一個清晰度，並回傳對應資料與檔名。
export function findVariant(listed, url) {
  if (!listed || !listed.ok || typeof url !== "string") return null;
  const want = url.split("?")[0];
  for (const video of listed.videos) {
    for (const option of video.options) {
      if (option.url === url || option.url.split("?")[0] === want) return option;
    }
  }
  return null;
}

// ---------- 圖片（分享選單裡的「複製圖片」「下載圖片」使用） ----------

const PHOTO_FORMATS = new Set(["jpg", "png", "webp", "gif"]);

// 只接受 https://pbs.twimg.com/media/... 的圖片，並統一成原圖（name=orig）。
// 頭像（profile_images）、橫幅、表情、卡片縮圖、影片封面（*_video_thumb）都不算。
export function normalizePhotoUrl(raw) {
  if (!raw || typeof raw !== "string") return null;
  let url;
  try {
    url = new URL(raw.trim().replace(/&amp;/g, "&"), "https://pbs.twimg.com");
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== "pbs.twimg.com") return null;
  if (url.username || url.password || url.port) return null;
  const m = url.pathname.match(/^\/media\/([A-Za-z0-9_-]{5,40})(?:\.([A-Za-z0-9]{3,4}))?$/);
  if (!m) return null;
  let format = String(url.searchParams.get("format") || m[2] || "jpg").toLowerCase();
  if (format === "jpeg") format = "jpg";
  if (!PHOTO_FORMATS.has(format)) return null;
  return {
    key: m[1],
    format,
    ext: format === "jpeg" ? "jpg" : format,
    url: `https://pbs.twimg.com/media/${m[1]}?format=${format}&name=orig`,
  };
}

// 從 srcset 取出候選網址。
export function urlsFromSrcset(srcset) {
  if (!srcset || typeof srcset !== "string") return [];
  return srcset
    .split(",")
    .map((part) => part.trim().split(/\s+/)[0])
    .filter(Boolean);
}

function photoMeta(media) {
  const info = media?.original_info || {};
  return { width: Number(info.width || media?.width) || 0, height: Number(info.height || media?.height) || 0 };
}

function photosOfTweet(tweet) {
  const entry = asTweet(tweet);
  if (!entry) return [];
  const out = [];
  const seen = new Set();
  const add = (raw, meta) => {
    const n = normalizePhotoUrl(raw);
    if (!n || seen.has(n.key)) return;
    seen.add(n.key);
    out.push({ ...n, ...photoMeta(meta) });
  };
  if (Array.isArray(entry.mediaDetails)) {
    for (const media of entry.mediaDetails) {
      if (String(media?.type || "").toLowerCase() === "photo") add(media.media_url_https || media.media_url || media.url, media);
    }
  }
  if (Array.isArray(entry.photos)) {
    for (const photo of entry.photos) add(photo?.url || photo?.media_url_https, photo);
  }
  // 注意：X 文章（article.cover_media）的封面不算貼文圖片，不列入。
  return out;
}

export function photoFilename({ screenName, tweetId, index, ext }) {
  const author = sanitizeToken(screenName, "x");
  const id = sanitizeToken(tweetId, "post");
  return `${author}_${id}_photo${(Number(index) || 0) + 1}.${ext || "jpg"}`;
}

// 列出貼文的圖片（原圖網址）。外層貼文沒有圖片時，也列出引用貼文的圖片。
export function listPhotos(payload, options = {}) {
  const root = asTweet(payload);
  if (!root) return { ok: false, error: "empty", photos: [] };
  const photos = [];
  const own = photosOfTweet(root);
  own.forEach((p, i) =>
    photos.push({
      ...p,
      quoted: false,
      filename: photoFilename({
        screenName: screenNameOf(root, options.fallbackScreenName),
        tweetId: tweetIdOf(root, options.fallbackTweetId),
        index: i,
        ext: p.ext,
      }),
    })
  );
  const quoted = quotedTweet(root);
  if (quoted) {
    const qs = photosOfTweet(quoted).filter((p) => !photos.some((x) => x.key === p.key));
    qs.forEach((p, i) =>
      photos.push({
        ...p,
        quoted: true,
        filename: photoFilename({
          screenName: screenNameOf(quoted, ""),
          tweetId: tweetIdOf(quoted, ""),
          index: i,
          ext: p.ext,
        }),
      })
    );
  }
  return { ok: true, photos };
}

// ---------- 影片讀取失敗原因 ----------

function hasHls(variants) {
  return (Array.isArray(variants) ? variants : []).some((v) => {
    const t = variantType(v);
    const u = variantUrl(v);
    return t.includes("mpegurl") || /\.m3u8(\?|$)/i.test(u);
  });
}

// 判斷 syndication 資料為什麼沒有可下載的 MP4，回傳較明確的原因代碼。
export function describeVideoFailure(payload, error) {
  const root = asTweet(payload);
  if (!root) return error || "empty";
  const tn = String(root.__typename || "");
  if (/tombstone|unavailable/i.test(tn) || root.tombstone) return "restricted";
  if (error === "no-mp4") {
    const lists = videoVariantLists(root).concat(quotedTweet(root) ? videoVariantLists(quotedTweet(root)) : []);
    if (lists.some(hasHls)) return "hls-only";
    return "no-mp4";
  }
  if (error === "no-video") {
    const card = root.card;
    const quoted = quotedTweet(root);
    if ((card && (card.name || card.card_type_url)) || (quoted && quoted.article) || root.article) return "external-or-article";
    return "no-video";
  }
  return error;
}
