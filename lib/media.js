// 从 X 公开推文数据挑出最高画质的 MP4、列出所有可选清晰度，并组成下载文件名。
// 这个文件不联网，也不读取账号或 cookie。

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

// 只接受 video.twimg.com 上的 https MP4，避免推文页面把下载指到别的网站。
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

// 一条推文里可下载的视频（含类型），顺序与 mediaDetails 相同。
export function videoMediaEntries(tweet) {
  const entry = asTweet(tweet);
  if (!entry) return [];
  const details = Array.isArray(entry.mediaDetails) ? entry.mediaDetails.filter(isVideoMedia) : [];
  if (details.length) {
    const topVariants =
      entry.video && Array.isArray(entry.video.variants) && entry.video.variants.length ? entry.video.variants : [];
    return details.map((media, index) => {
      let variants = mediaVariants(media);
      // mediaDetails 里的视频没有 variants 时，若只有一个视频，改用顶层 video.variants。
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

// 一条推文里可下载的视频，顺序与 mediaDetails 相同。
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

// quoted 为 true 时，下载引用推文的视频，而不是外层推文。
// 返回 ok:false 时，error 可能是 fetch-quote（只有引用编号，要再读一次）。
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

// ---------- 清晰度列表（分享菜单里的「下载视频」使用） ----------

// 依较短边标示清晰度：1920x1080、1080x1920 都是 1080p；480x270 是 270p。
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

// 列出一个视频所有可下载的 MP4：去重、由高到低排序，并附上清晰度标签与文件名。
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

// 返回推文（含引用推文）所有视频的清晰度列表。
// 外层推文没有视频、但引用了有视频的推文时，改列出引用推文的视频。
// 引用推文只有编号、数据不完整时，返回 fetch-quote，由后台脚本再读一次。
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
    const en = options.uiLang === "en";
    let title = gif ? "GIF" : (en ? "Video" : "视频");
    if (group.count > 1) title += ` ${group.index + 1}`;
    if (group.quoted) title = (en ? "Quoted post · " : "引用推文 · ") + title;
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

// 确认用户选的网址确实是这条推文列出的其中一个清晰度，并返回对应数据与文件名。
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

// ---------- 图片（分享菜单里的「复制图片」「下载图片」使用） ----------

const PHOTO_FORMATS = new Set(["jpg", "png", "webp", "gif"]);

// 只接受 https://pbs.twimg.com/media/... 的图片，并统一成原图（name=orig）。
// 头像（profile_images）、横幅、表情、卡片缩略图、视频封面（*_video_thumb）都不算。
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
  if (m) {
    let format = String(url.searchParams.get("format") || m[2] || "jpg").toLowerCase();
    if (format === "jpeg") format = "jpg";
    if (!PHOTO_FORMATS.has(format)) return null;
    return {
      key: m[1],
      format,
      ext: format,
      url: `https://pbs.twimg.com/media/${m[1]}?format=${format}&name=orig`,
    };
  }
  // v1.4.2：其他 pbs.twimg.com 图片路径（视频封面、卡片图等）也允许，保留原路径并请求原尺寸。
  const other = url.pathname.match(/^\/(tweet_video_thumb|ext_tw_video_thumb|amplify_video_thumb|card_img|ad_img)\/([A-Za-z0-9_\-\/.]{3,200}?)(?:\.(jpg|jpeg|png|webp|gif))?$/i);
  if (!other || other[2].includes("..")) return null;
  let format2 = String(other[3] || url.searchParams.get("format") || "jpg").toLowerCase();
  if (!PHOTO_FORMATS.has(format2) && format2 !== "jpeg") return null;
  if (format2 === "jpeg") format2 = "jpg";
  const base = other[3] ? url.pathname.replace(/\.(jpg|jpeg|png|webp|gif)$/i, "") : url.pathname;
  const key = (other[1] + "_" + other[2]).replace(/[^A-Za-z0-9_-]/g, "_").slice(-60);
  return {
    key,
    format: format2,
    ext: format2,
    url: `https://pbs.twimg.com${base}?format=${format2}&name=orig`,
    pathStyle: true,
  };
}

// 从 srcset 取出候选网址。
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
  // 注意：X 文章（article.cover_media）的封面不算推文图片，不列入。
  return out;
}

export function photoFilename({ screenName, tweetId, index, ext }) {
  const author = sanitizeToken(screenName, "x");
  const id = sanitizeToken(tweetId, "post");
  return `${author}_${id}_photo${(Number(index) || 0) + 1}.${ext || "jpg"}`;
}

// 列出推文的图片（原图网址）。外层推文没有图片时，也列出引用推文的图片。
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

// ---------- 视频读取失败原因 ----------

function hasHls(variants) {
  return (Array.isArray(variants) ? variants : []).some((v) => {
    const t = variantType(v);
    const u = variantUrl(v);
    return t.includes("mpegurl") || /\.m3u8(\?|$)/i.test(u);
  });
}

// 判断 syndication 数据为什么没有可下载的 MP4，返回较明确的原因代码。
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
