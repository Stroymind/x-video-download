// 在 x.com / twitter.com 推文的「分享」菜单里加入「下载视频」，并可选择清晰度。
// 分享菜单是 X 动态生成的，所以会持续观看页面变化。不下载时不联网。

(function xvdMain() {
  const STATUS_RE = /^\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d+)/;
  const THUMB_RE = /(?:amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb|video_thumb)\//;
  const QUOTED_SELECTOR =
    "[data-slot='embedded-tweet-frame'], [data-testid='quoteTweet'], .embedded-tweet, [data-testid='card.wrapper'] [role='link'] article";
  const VIDEO_LABELS = new Set([
    "video",
    "gif",
    "animated gif",
    "embedded video",
    "影片",
    "視頻",
    "视频",
    "動畫",
    "动画",
    "動圖",
    "动图",
  ]);
  const POST_SELECTOR = "article[data-testid='tweet'], article, [data-testid='tweet']";
  // 推文容器：新版（article）、旧版（article[data-testid='tweet']），以及少数没有 article 的布局。
  const POST_FALLBACK_SELECTOR = "[data-testid='cellInnerDiv']";
  const SHARE_WINDOW_MS = 4000;
  const SHARE_RETRY_MS = [0, 16, 50, 140, 350, 900];
  const SVG_NS = "http://www.w3.org/2000/svg";

  // 分享按钮的 aria-label（多种语言）。只匹配开头，避免误判其他按钮。
  const SHARE_LABEL_RE =
    /^(share|分享|共有|공유|compartir|partager|teilen|condividi|compartilhar|delen|paylaş|udostępnij|поделиться|поділитися|bagikan|chia sẻ|แชร์|مشاركة|साझा|शेयर|شیئر|اشتراک|dela|jaga|kongsi|මෙය|শেয়ার|பகிர்|sdílet|zdieľať|megosztás|διαμοιρασ|distribui|partajeaz|сподели|podeli|podijeli|kopīgot|bendrinti|jaga|jagamine|jaa|dele|dela)/i;
  const NON_SHARE_TESTID = new Set([
    "reply",
    "retweet",
    "unretweet",
    "like",
    "unlike",
    "bookmark",
    "removeBookmark",
    "caret",
    "app-text-transition-container",
  ]);
  const NON_SHARE_LABEL_RE =
    /^(reply|repost|retweet|like|unlike|bookmark|remove bookmark|more|views?|analytics|回覆|回复|回應|轉發|转发|轉推|转推|喜歡|喜欢|讚|赞|加入書籤|加入书签|移除書籤|書籤|书签|更多|查看|回信|リポスト|いいね|ブックマーク|もっと見る|답글|재게시|마음에|북마크|더 보기)/i;

  // 分享菜单常见项目文字；「···」更多菜单常见项目文字。用来确认打开的是分享菜单。
  const SHARE_MENU_RE =
    /(copy link|share post|share via|send via|direct message|post this|post video|add to folder|add to bookmarks|複製.*連結|复制.*链接|通过.*发送|通过聊天|通过私信|分享帖子|分享貼文|添加到文件夹|加入資料夾|新增至資料夾|发布视频|發佈影片|發布影片|透過.*分享|通过.*分享|私訊|私信|連結をコピー|リンクをコピー|共有|ダイレクトメッセージ|링크.*복사|공유|mensaje directo|copiar enlace|copier le lien|link kopieren)/i;
  const MORE_MENU_RE =
    /(not interested|mute @|block @|report post|report @|add\/remove|follow @|unfollow @|不感興趣|不感兴趣|靜音|静音|封鎖|屏蔽|檢舉|举报|跟隨|关注|關於此帳號|リストに追加|興味がない|ミュート|ブロック|報告)/i;

  const DOWNLOAD_ICON =
    "M11.99 16l-5.7-5.7L7.7 8.88l3.29 3.3V2.59h2v9.59l3.3-3.3 1.41 1.42-5.71 5.7zM21 15l-.02 3.51c0 1.38-1.12 2.49-2.5 2.49H5.5C4.11 21 3 19.88 3 18.5V15h2v3.5c0 .28.22.5.5.5h12.98c.28 0 .5-.22.5-.5L19 15h2z";
  const CHEVRON_ICON = "M14.586 12L7.543 4.96l1.414-1.42L17.414 12l-8.457 8.46-1.414-1.42L14.586 12z";

  function parseStatusHref(href) {
    if (!href || typeof href !== "string") return null;
    let url;
    try {
      url = new URL(href.trim(), "https://x.com");
    } catch {
      return null;
    }
    const match = url.pathname.match(STATUS_RE);
    if (!match) return null;
    return { screenName: match[1], id: match[2] };
  }

  function statusFromLocation() {
    const loc = globalThis.__XVD_LOCATION || location;
    const path = loc.pathname || "";
    const origin = loc.origin && loc.origin !== "null" ? loc.origin : "https://x.com";
    return parseStatusHref(path.startsWith("/") ? origin + path : path);
  }

  function extensionRuntime() {
    try {
      if (
        typeof chrome !== "undefined" &&
        chrome.runtime &&
        chrome.runtime.id &&
        typeof chrome.runtime.sendMessage === "function"
      ) {
        return chrome.runtime;
      }
    } catch {
      /* 一般网页没有 chrome.runtime。 */
    }
    return globalThis.__XVD_TEST || null;
  }

  function isTimeLink(anchor) {
    if ((anchor.id || "").endsWith("-time")) return true;
    if (anchor.querySelector("time")) return true;
    const href = anchor.getAttribute("href") || "";
    // 时间链接只会指向 /user/status/ID 本身，不会是 /photo/、/video/、/analytics。
    const exact = /^\/(?:[A-Za-z0-9_]{1,15}|i(?:\/web)?)\/status(?:es)?\/\d+\/?(?:[?#].*)?$/.test(href.replace(/^https?:\/\/[^/]+/, ""));
    const text0 = (anchor.textContent || "").trim();
    // 时间轴上的相对时间：3s、5m、12h、2d、3w，或「3 小时」「5分钟」。
    if (exact && /^\d+\s*(s|m|h|d|w|秒|分鐘|分钟|分|小時|小时|時|时|天|週|周)$/i.test(text0)) return true;
    if (exact && /^(now|剛剛|刚刚|たった今)$/i.test(text0)) return true;
    const text = (anchor.textContent || "").trim();
    if (!text || text.length > 48) return false;
    return /\d/.test(text) && /[:·年日]|AM|PM|月|小時|分钟|分鐘|now|Nov|Dec|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct/i.test(text);
  }

  // 找出这条推文自己的编号。时间链接最可靠；引用推文的链接排在后面，不会被选到。
  function postContainerOf(node) {
    if (!node || !node.closest) return null;
    return node.closest(POST_SELECTOR) || node.closest(POST_FALLBACK_SELECTOR);
  }

  function statusFromArticle(article) {
    if (!article) return statusFromLocation();
    const found = [];
    for (const anchor of article.querySelectorAll("a[href*='/status/']")) {
      if (anchor.getAttribute("aria-hidden") === "true") continue;
      const owner = anchor.closest(POST_SELECTOR);
      if (owner && owner !== article) continue;
      // 引用推文／嵌入推文里的链接不是这条推文自己的编号。
      if (inQuoted(anchor, article)) continue;
      const status = parseStatusHref(anchor.getAttribute("href") || "");
      if (status) found.push({ anchor, status });
    }
    const timeLink = found.find((item) => isTimeLink(item.anchor));
    // 单条推文页：网址上的编号就是主推文；若这张卡片的时间链接指向别的编号（例如上层推文），
    // 只要卡片内有网址上的编号，就以网址为准……除非时间链接本身属于这张卡片且网址编号不在卡片中。
    const fromUrlEarly = statusFromLocation();
    if (timeLink) {
      if (fromUrlEarly && fromUrlEarly.id !== timeLink.status.id && found.some((f) => f.status.id === fromUrlEarly.id)) {
        const main = article.ownerDocument.querySelector(POST_SELECTOR);
        if (main === article) return found.find((f) => f.status.id === fromUrlEarly.id).status;
      }
      return timeLink.status;
    }
    const ids = [...new Set(found.map((item) => item.status.id))];
    const fromUrl = statusFromLocation();
    if (fromUrl && ids.includes(fromUrl.id)) return found.find((item) => item.status.id === fromUrl.id).status;
    if (found.length) return found[0].status;
    const wrap = article.closest("[data-href*='/status/']");
    const fromWrap = wrap ? parseStatusHref(wrap.getAttribute("data-href") || "") : null;
    if (fromWrap) return fromWrap;
    // 单条推文页：主要推文没有时间链接时，用网址。
    if (fromUrl && article.querySelector("[data-testid='tweetText'], [role='group']")) {
      const main = article.ownerDocument.querySelector("article[data-testid='tweet']");
      if (main === article || !article.closest("[data-testid='quoteTweet']")) return fromUrl;
    }
    return null;
  }

  function articleHasVideo(article) {
    if (article.querySelector("video, [data-testid='videoPlayer'], [data-testid='videoComponent']")) return true;
    for (const image of article.querySelectorAll("img, [style*='background-image']")) {
      const src = `${image.getAttribute("src") || ""} ${image.getAttribute("srcset") || ""} ${image.getAttribute("style") || ""}`;
      if (THUMB_RE.test(src)) return true;
    }
    for (const node of article.querySelectorAll("[aria-label]")) {
      const label = (node.getAttribute("aria-label") || "").trim().toLowerCase();
      if (VIDEO_LABELS.has(label) || /^(embedded video|video player|影片播放器|视频播放器)/.test(label)) return true;
    }
    for (const anchor of article.querySelectorAll("a[href*='/video/'], a[href*='/gif/'], a[href^='/i/status/']")) {
      if (/\/(video|gif)\/\d+/.test(anchor.getAttribute("href") || "")) return true;
    }
    // 视频播放器外框（新版 role=group aria-label="Video"，旧版 data-testid）。
    if (article.querySelector("[data-testid='previewInterstitial'], [data-testid='playButton'], [aria-label='Video'] [aria-label='Play'], [aria-label='GIF']")) return true;
    // 敏感内容遮罩：媒体被遮住时仍可能是视频，交给公开界面判断，但先当作可能有视频。
    return false;
  }

  function inQuoted(node, article) {
    const q = node.closest(QUOTED_SELECTOR);
    if (q && q !== article && article.contains(q)) return true;
    const owner = node.closest("article");
    return !!(owner && owner !== article && article.contains(owner));
  }

  // 只看这条推文自己的视频（不含引用推文）。
  function ownHasVideo(article) {
    return articleHasVideo(article);
  }

  // 从推文 DOM 取出图片（含引用推文里的图片），统一成原图网址，排除头像、表情、卡片图、视频封面。
  function normalizePhotoUrl(raw) {
    if (!raw || typeof raw !== "string") return null;
    let url;
    try {
      url = new URL(raw.trim().replace(/&amp;/g, "&"), "https://pbs.twimg.com");
    } catch {
      return null;
    }
    if (url.protocol !== "https:" || url.hostname !== "pbs.twimg.com") return null;
    const m = url.pathname.match(/^\/media\/([A-Za-z0-9_-]{5,40})(?:\.([A-Za-z0-9]{3,4}))?$/);
    if (!m) return null;
    let format = String(url.searchParams.get("format") || m[2] || "jpg").toLowerCase();
    if (format === "jpeg") format = "jpg";
    if (!["jpg", "png", "webp", "gif"].includes(format)) return null;
    return { key: m[1], format, ext: format, url: `https://pbs.twimg.com/media/${m[1]}?format=${format}&name=orig` };
  }

  function photosFromArticle(article, status) {
    if (!article) return [];
    const out = [];
    const seen = new Set();
    const add = (raw, quoted) => {
      const n = normalizePhotoUrl(raw);
      if (!n || seen.has(n.key)) return;
      seen.add(n.key);
      out.push({ ...n, quoted: !!quoted });
    };
    for (const img of article.querySelectorAll("img")) {
      // X 文章的封面图不是推文图片。
      if (img.closest("[class*='article-card'], [data-testid='article-cover-image']")) continue;
      const src = img.getAttribute("src") || "";
      const quoted = inQuoted(img, article);
      add(src, quoted);
      const srcset = img.getAttribute("srcset") || "";
      for (const part of srcset.split(",")) add(part.trim().split(/\s+/)[0], quoted);
    }
    for (const node of article.querySelectorAll("[style*='pbs.twimg.com/media/']")) {
      const style = node.getAttribute("style") || "";
      const m = style.match(/https:\/\/pbs\.twimg\.com\/media\/[^"')\s]+/);
      if (m) add(m[0], inQuoted(node, article));
    }
    // 链接 /status/<id>/photo/n 但图片尚未加载时，无法得知网址，交给公开界面补。
    void status;
    // 自己的图片排前面，引用推文的图片排后面。
    return out.filter((p) => !p.quoted).concat(out.filter((p) => p.quoted));
  }

  function photoLinksInArticle(article) {
    if (!article) return false;
    return !!article.querySelector("a[href*='/photo/']");
  }

  function labelOf(element) {
    return (element.getAttribute("aria-label") || element.getAttribute("title") || "").trim();
  }

  function looksLikeShareIcon(button) {
    if (button.querySelector("svg use[href*='share']")) return true;
    for (const path of button.querySelectorAll("svg path")) {
      const d = path.getAttribute("d") || "";
      // X 的「分享」图标：向上箭头加托盘。
      if (/M12 2\.59l5\.7 5\.7/.test(d) || (/V16h-2V6\.41/.test(d) && /M21 15/.test(d))) return true;
      // 旧版「上传托盘」分享图标（M4 12v...）。
      if (/^M4 12v/.test(d) && /M21 15/.test(d)) return true;
      if (/M12 1\.59/.test(d) && /M21 15/.test(d)) return true;
    }
    return false;
  }

  // 判断点到的元素是否为推文操作栏上的「分享」按钮。
  function shareButtonFrom(target) {
    if (!target || !target.closest) return null;
    let button = target.closest("button, [role='button'], [data-engagement-action='share']");
    if (!button) return null;
    // data-engagement-action 可能在按钮外层的包装元素上。
    const actionWrap = button.closest("[data-engagement-action]") || (target.closest && target.closest("[data-engagement-action]"));
    const action = actionWrap ? actionWrap.getAttribute("data-engagement-action") : "";
    if (actionWrap && actionWrap !== button && action === "share" && !button.matches("button, [role='button']")) {
      button = actionWrap.querySelector("button, [role='button']") || actionWrap;
    }
    const article = postContainerOf(button);
    if (!article) return null;
    // 新版 X（2026 改版）的分享按钮：data-engagement-action="share"，没有 data-testid。
    if (action === "share" || button.getAttribute("data-engagement-action") === "share") return { button, article };
    if (action && action !== "share") return null;
    const earlyLabel = labelOf(button);
    if (button.querySelector("svg use[href*='share']")) return { button, article };
    const testid = button.getAttribute("data-testid") || "";
    if (NON_SHARE_TESTID.has(testid) || button.closest("[data-testid='caret']")) return null;
    const group = button.closest("[role='group']");
    if (!group || !article.contains(group)) {
      // 没有操作栏容器时，只接受明确的分享标签或分享图标。
      if ((earlyLabel && SHARE_LABEL_RE.test(earlyLabel) && !NON_SHARE_LABEL_RE.test(earlyLabel)) || looksLikeShareIcon(button)) {
        return { button, article };
      }
      return null;
    }
    // 操作栏通常有回复按钮；没有时仍可用分享标签／图标判断。
    const hasReply = group.querySelector(
      "[data-testid='reply'], [data-engagement-action='reply'], [aria-label*='Reply'], [aria-label*='Replies'], [aria-label*='回覆'], [aria-label*='回复'], [aria-label*='返信']"
    );
    if (!hasReply && !(earlyLabel && SHARE_LABEL_RE.test(earlyLabel)) && !looksLikeShareIcon(button)) return null;
    // 按钮必须属于这条推文本身，而不是里面的引用推文。
    if (inQuoted(group, article)) return null;
    // 按钮必须属于这条推文本身，而不是里面的引用推文。
    const owner = group.closest(POST_SELECTOR);
    if (owner && owner !== article) return null;

    const label = labelOf(button);
    if (label && NON_SHARE_LABEL_RE.test(label)) return null;
    if (label && SHARE_LABEL_RE.test(label)) return { button, article };
    if (looksLikeShareIcon(button)) return { button, article };
    if (label) return null;

    // 没有文字标签时：操作栏最后一个按钮通常是分享。
    const buttons = [...group.querySelectorAll("button, [role='button']")].filter(
      (item) => item.closest("[role='group']") === group
    );
    const last = buttons[buttons.length - 1];
    if (last === button && buttons.length >= 3) return { button, article };
    return null;
  }

  function svgIcon(doc, d, className) {
    const svg = doc.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", className);
    const path = doc.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
    return svg;
  }

  // v1.4.2：界面语言（uiLang，保存在 chrome.storage.sync，默认 zh）。
  let uiLang = "zh";
  const I18N = {
    zh: {
      downloadVideo: "下载视频",
      copyImage: "复制图片",
      downloadImage: "下载图片",
      copyFull: "复制全文",
      exportPost: "导出推文",
      downloadAll: "下载全部（{n} 张）",
      imageN: "图片 {n}",
      original: "原图",
      quoted: "引用推文",
      pickCopy: "选择要复制的图片",
      pickDownload: "选择要下载的图片",
      copiedImage: "已复制原图",
      preparingImage: "正在准备原图…",
      copyImageFail: "无法复制图片，请改用「下载图片」",
      downloadStartedN: "已下载 {n} 张图片",
      downloadingN: "正在下载 {n} 张图片…",
      downloadingOne: "正在下载图片…",
      downloadedOne: "已下载图片",
      downloadStarted: "已开始下载",
      noResponse: "扩展程序没有响应，请刷新页面后再试",
      downloadFail: "浏览器无法开始下载",
      pickQuality: "选择清晰度",
      videoReadFail: "无法读取这条推文的视频，请稍后再试",
      noVideo: "这条推文没有可下载的公开视频",
      video: "视频",
      highest: "最高",
      downloadStartedQ: "已开始下载{q}",
      noId: "找不到这条推文的编号",
      readingQualities: "正在读取清晰度…",
      preparingText: "正在整理全文…",
      copiedPost: "已复制全文",
      copiedPostTruncated: "已复制全文（长推文仍为折叠状态，只含显示的部分）",
      copiedArticlePreview: "已复制文章预览（没有完整正文）",
      postReadFail: "无法读取这条推文的内容",
      clipboardFail: "无法写入剪贴板，请重试",
      preparing: "正在整理内容…",
      exportedMdPartial: "已导出 Markdown（内容不完整）",
      exportedMd: "已导出 Markdown",
      downloadingImage: "正在下载原图 {n}/{total}…",
      exportedImages: "已导出（含 {n} 张图）",
      exportedImagesFailed: "已导出（含 {n} 张图，{f} 张读取失败，保留原网址）",
      exportFail: "导出失败，请重试",
      copyOriginal: "复制原图",
      downloadOriginal: "下载原图",
      exportedPost: "已导出推文",
      subtitles: "双语字幕",
      subtitlesOff: "关闭双语字幕",
      downloadSrt: "下载双语字幕",
    },
    en: {
      downloadVideo: "Download video",
      copyImage: "Copy image",
      downloadImage: "Download images",
      copyFull: "Copy full post",
      exportPost: "Export post",
      downloadAll: "Download all ({n})",
      imageN: "Image {n}",
      original: "Original",
      quoted: "Quoted post",
      pickCopy: "Choose an image to copy",
      pickDownload: "Choose an image to download",
      copiedImage: "Original image copied",
      preparingImage: "Preparing original image…",
      copyImageFail: "Couldn't copy image, try \"Download image\" instead",
      downloadStartedN: "Downloaded {n} images",
      downloadingN: "Downloading {n} images...",
      downloadingOne: "Downloading image...",
      downloadedOne: "Downloaded image",
      downloadStarted: "Download started",
      noResponse: "Extension not responding, please refresh the page and try again",
      downloadFail: "Browser couldn't start the download",
      pickQuality: "Choose quality",
      videoReadFail: "Couldn't read this post's video, please try again later",
      noVideo: "This post has no downloadable public video",
      video: "Video",
      highest: "Best",
      downloadStartedQ: "Download started{q}",
      noId: "Couldn't find this post's ID",
      readingQualities: "Loading qualities…",
      preparingText: "Preparing full post…",
      copiedPost: "Full post copied",
      copiedPostTruncated: "Post copied (long post still collapsed, only the visible part)",
      copiedArticlePreview: "Article preview copied (full text unavailable)",
      postReadFail: "Couldn't read this post's content",
      clipboardFail: "Couldn't write to clipboard, please try again",
      preparing: "Preparing content…",
      exportedMdPartial: "Exported Markdown (content incomplete)",
      exportedMd: "Exported Markdown",
      downloadingImage: "Downloading original image {n}/{total}…",
      exportedImages: "Exported ({n} images)",
      exportedImagesFailed: "Exported ({n} images, {f} failed, kept original URLs)",
      exportFail: "Export failed, please try again",
      copyOriginal: "Copy original image",
      downloadOriginal: "Download original image",
      exportedPost: "Post exported",
      subtitles: "Bilingual subtitles",
      subtitlesOff: "Hide subtitles",
      downloadSrt: "Download subtitles",
    },
  };
  function t(key, vars) {
    let str = (I18N[uiLang] && I18N[uiLang][key]) || I18N.zh[key] || key;
    if (vars) for (const k of Object.keys(vars)) str = str.split("{" + k + "}").join(String(vars[k]));
    return str;
  }
  function normalizeUiLang(lang) {
    return lang === "en" ? "en" : "zh";
  }

  function boot(doc, runtime) {
    const win = doc.defaultView;
    const INSTANCE_ID = String(Date.now()) + "_" + Math.random().toString(36).slice(2, 8);
    try {
      if (doc.documentElement && doc.documentElement.dataset) doc.documentElement.dataset.xvdActive = INSTANCE_ID;
      // 启动时清除扩展热重载前的残留菜单与提示条
      for (const stale of doc.querySelectorAll(".xvd-root, .xvd-toast")) stale.remove();
    } catch {
      /* ignore */
    }
    let pending = null; // { article, button, status, hasVideo, at }
    let otherPopup = null; // 最近一次点了「···」等其他菜单按钮
    let variantsCache = new Map();
    const VARIANTS_CACHE_MAX = 100;
    // v1.4.3：右键「复制原图」与「导出推文」共用预取缓存（最多 16 条，60 秒）。
    let photoPrefetch = new Map();
    const PHOTO_PREFETCH_MAX = 16;
    const PHOTO_PREFETCH_TTL = 60 * 1000;

    const now = () => Date.now();

    function touchVariantsCache(key, entry) {
      variantsCache.delete(key);
      variantsCache.set(key, entry);
      while (variantsCache.size > VARIANTS_CACHE_MAX) {
        variantsCache.delete(variantsCache.keys().next().value);
      }
    }

    function touchPhotoPrefetch(key, entry) {
      photoPrefetch.delete(key);
      photoPrefetch.set(key, entry);
      while (photoPrefetch.size > PHOTO_PREFETCH_MAX) {
        photoPrefetch.delete(photoPrefetch.keys().next().value);
      }
    }

    function ensurePngBlob(entry) {
      if (!entry) return null;
      if (entry.pngBlob) return Promise.resolve(entry.pngBlob);
      if (entry.pngPromise) return entry.pngPromise;
      const srcPromise = entry.dataUrl
        ? Promise.resolve({ ok: true, dataUrl: entry.dataUrl })
        : entry.promise || Promise.resolve(null);
      entry.pngPromise = srcPromise
        .then((res) => {
          if (!res || !res.ok || !res.dataUrl) throw new Error((res && res.message) || "fetch");
          return dataUrlToPngBlob(res.dataUrl);
        })
        .then((blob) => {
          entry.pngBlob = blob;
          return blob;
        })
        .catch((err) => {
          entry.pngPromise = null;
          throw err;
        });
      entry.pngPromise.catch(() => {});
      return entry.pngPromise;
    }

    function prefetchPhoto(url, opts) {
      if (!url) return null;
      const hit = photoPrefetch.get(url);
      if (hit && (hit.promise || (hit.dataUrl && now() - hit.at < PHOTO_PREFETCH_TTL))) {
        touchPhotoPrefetch(url, hit);
        if (opts && opts.png) ensurePngBlob(hit);
        return hit;
      }
      const entry = { at: now(), promise: null, dataUrl: null, result: null, pngBlob: null, pngPromise: null };
      entry.promise = Promise.resolve()
        .then(() => runtime.sendMessage({ type: "xvd-fetch-photo", url, uiLang }))
        .then((res) => {
          entry.result = res || null;
          if (res && res.ok && res.dataUrl) entry.dataUrl = res.dataUrl;
          entry.promise = null;
          entry.at = now();
          return entry.result;
        })
        .catch(() => {
          entry.promise = null;
          entry.result = null;
          return null;
        });
      touchPhotoPrefetch(url, entry);
      if (opts && opts.png) ensurePngBlob(entry);
      return entry;
    }

    async function fetchPhotoCached(url) {
      const entry = prefetchPhoto(url);
      if (entry && entry.dataUrl) return { ok: true, dataUrl: entry.dataUrl };
      if (entry && entry.promise) {
        const res = await entry.promise;
        if (res && res.ok && res.dataUrl) return res;
      }
      try {
        return await runtime.sendMessage({ type: "xvd-fetch-photo", url, uiLang });
      } catch {
        return { ok: false };
      }
    }

    function recordTrigger(event) {
      const target = event.target;
      // v1.5.1：右键按下瞬间提前 100ms+ 预取原图并后台转 PNG，弹出菜单点击「复制原图」几乎瞬间完成。
      if (event && event.button === 2) {
        const photoHit = photoImageFromTarget(target);
        if (photoHit) {
          const info = photoContextStatus(photoHit.img);
          lastPhotoContext = { photo: { ...photoHit.photo, index: info.index }, status: info.status, at: now() };
          prefetchPhoto(photoHit.photo.url, { png: true });
        }
        return;
      }
      const hit = shareButtonFrom(target);
      if (hit) {
        const status = statusFromArticle(hit.article);
        pending = {
          article: hit.article,
          button: hit.button,
          status,
          hasVideo: articleHasVideo(hit.article),
          at: now(),
        };
        if (status && status.id) {
          prefetch(status);
          warmFullPost(stateFor(pending), false);
        }
        scheduleRetries();
        return;
      }
      if (target && target.closest && target.closest("[role='menu'], [data-share-menu], .xvd-root")) return;
      // 点了其他会打开菜单的按钮（例如 ···），就不要把接下来的菜单当成分享菜单。
      const other = target && target.closest ? target.closest("button, [role='button'], a[role='link']") : null;
      if (other && (other.getAttribute("aria-haspopup") || other.getAttribute("data-testid") === "caret")) {
        pending = null;
        otherPopup = { at: now() };
      } else if (other) {
        otherPopup = null;
      }
    }

    doc.addEventListener("pointerdown", recordTrigger, true);
    // v1.4.5：鼠标移到「分享」按钮上就预热清晰度与图片数据，点开菜单时已经准备好。
    let lastHoverButton = null;
    doc.addEventListener("pointerover", (event) => {
      const target = event.target;
      const button = target && target.closest ? target.closest("button, [role='button']") : null;
      if (!button || button === lastHoverButton) return;
      lastHoverButton = button;
      const hit = shareButtonFrom(button);
      if (!hit) return;
      const status = statusFromArticle(hit.article);
      if (status && status.id) {
        prefetch(status);
        warmFullPost(
          stateFor({ article: hit.article, button: hit.button, status, hasVideo: articleHasVideo(hit.article), at: now() }),
          false
        );
      }
    }, { capture: true, passive: true });
    doc.addEventListener("click", (event) => {
      // 键盘触发（Enter/Space）只会有 click。
      if (event.detail === 0) recordTrigger(event);
    }, true);
    doc.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      const active = doc.activeElement;
      if (active && shareButtonFrom(active)) recordTrigger({ target: active });
    }, true);

    function prefetch(status) {
      const key = status.id;
      const hit = variantsCache.get(key);
      if (hit && (hit.promise || now() - hit.at < 4 * 60 * 1000)) {
        touchVariantsCache(key, hit);
        return hit;
      }
      const entry = { at: now(), promise: null, result: null };
      entry.promise = Promise.resolve()
        .then(() => runtime.sendMessage({ type: "xvd-variants", tweetId: status.id, screenName: status.screenName, uiLang }))
        .then((result) => {
          entry.result = result || { ok: false, message: t("noResponse") };
          entry.promise = null;
          entry.at = now();
          // 失败结果也保留一段时间，避免菜单开着时每 0.7 秒重复请求。
          return entry.result;
        })
        .catch(() => {
          entry.promise = null;
          entry.result = { ok: false, message: t("noResponse") };
          return entry.result;
        });
      touchVariantsCache(key, entry);
      return entry;
    }

    function menuRoot(menu) {
      return menu.closest("[data-testid='Dropdown']") || menu;
    }

    // 新版 X 的分享菜单有 data-share-menu，并以 aria-labelledby 指向打开它的分享按钮。
    function menuOwnerButton(menu) {
      const ids = [];
      for (const node of [menu, menu.parentElement, menu.closest("[data-share-menu]")]) {
        const v = node && node.getAttribute && node.getAttribute("aria-labelledby");
        if (v) ids.push(...v.split(/\s+/));
      }
      for (const id of ids) {
        const el = id && doc.getElementById(id);
        if (el) return el;
      }
      return null;
    }

    function expandedShareButton() {
      const list = [...doc.querySelectorAll("[aria-expanded='true']")].filter(
        (el) => el.matches("button, [role='button']") && shareButtonFrom(el)
      );
      return list.length === 1 ? list[0] : list.length > 1 ? list[list.length - 1] : null;
    }

    function isShareMenu(menu, trigger) {
      if (menu.querySelector(".xvd-menu-item")) return true;
      if (menu.matches("[data-share-menu]") || menu.querySelector("[data-share-menu]") || menu.closest("[data-share-menu]")) return true;
      const owner = menuOwnerButton(menu);
      if (owner && shareButtonFrom(owner)) return true;
      const text = menu.textContent || "";
      if (MORE_MENU_RE.test(text) && !SHARE_MENU_RE.test(text)) return false;
      if (menu.querySelector("[data-testid='caret'], [href*='/i/report'], [data-testid*='block'], [data-testid*='mute']")) return false;
      if (SHARE_MENU_RE.test(text)) return true;
      // 语言不在列表内时，只要刚刚点的是分享按钮，而且菜单里有项目，就视为分享菜单。
      return !!(trigger && menu.querySelector("[role='menuitem']"));
    }

    function nativeItems(menu) {
      return [...menu.querySelectorAll("[role='menuitem']")].filter((item) => !item.closest(".xvd-root"));
    }

    // 复制 X 原生菜单项目的样式，让「下载视频」看起来像内置功能。
    // v1.4.5：同一菜单只采样一次原生项的 getComputedStyle，避免多次强制回流。
    function sampleMenuStyle(sample) {
      if (!sample || !win || typeof win.getComputedStyle !== "function") return null;
      const cached = sample.__xvdStyleSample;
      if (cached && now() - cached.at < 2000) return cached;
      try {
        const cs = win.getComputedStyle(sample);
        if (!cs) return null;
        const props = {};
        for (const prop of ["color", "fontFamily", "fontSize", "fontWeight", "lineHeight", "paddingTop", "paddingBottom", "paddingLeft", "paddingRight"]) {
          if (cs[prop]) props[prop] = cs[prop];
        }
        let iconColor = "";
        let iconGap = "";
        const sampleIcon = sample.querySelector("svg");
        if (sampleIcon) {
          const ics = win.getComputedStyle(sampleIcon);
          if (ics && ics.color) iconColor = ics.color;
          const holder = sampleIcon.parentElement;
          if (holder && holder !== sample) {
            const hcs = win.getComputedStyle(holder);
            const gap = hcs && (hcs.marginInlineEnd || hcs.marginRight);
            if (gap && parseFloat(gap) > 0) iconGap = gap;
          }
        }
        let textColor = "";
        const textNode = [...sample.querySelectorAll("span, div")].find((node) => (node.textContent || "").trim());
        if (textNode) {
          const tcs = win.getComputedStyle(textNode);
          if (tcs && tcs.color) textColor = tcs.color;
        }
        const res = { at: now(), props, iconColor, iconGap, textColor, display: cs.display || "" };
        sample.__xvdStyleSample = res;
        return res;
      } catch {
        return null;
      }
    }

    function adoptNativeStyles(item, sample) {
      const s = sampleMenuStyle(sample);
      if (!s) return;
      for (const prop of Object.keys(s.props)) item.style[prop] = s.props[prop];
      item.style.backgroundColor = "transparent";
      const icon = item.querySelector(".xvd-menu-icon");
      if (icon && s.iconColor) icon.style.color = s.iconColor;
      if (s.iconGap) {
        const iconWrap = item.querySelector(".xvd-menu-icon-wrap");
        if (iconWrap) iconWrap.style.marginInlineEnd = s.iconGap;
      }
      if (s.textColor) item.style.color = s.textColor;
    }

    function markTheme(root, sample) {
      if (!win || typeof win.getComputedStyle !== "function") return;
      if (sample && sample.__xvdThemeSample && now() - sample.__xvdThemeSample.at < 2000) {
        root.classList.toggle("xvd-dark", sample.__xvdThemeSample.dark === true);
        return;
      }
      let node = sample || root.parentElement;
      let dark = null;
      try {
        while (node && dark === null) {
          const cs = win.getComputedStyle(node);
          const bg = (cs && cs.backgroundColor) || "";
          const m = bg.match(/rgba?\(([^)]+)\)/);
          if (m) {
            const parts = m[1].split(",").map((v) => parseFloat(v));
            if (parts.length < 4 || parts[3] > 0.1) {
              const lum = (0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2]) / 255;
              dark = lum < 0.5;
            }
          }
          node = node.parentElement;
        }
        if (dark === null) {
          const rcs = win.getComputedStyle(root);
          const color = (rcs && rcs.color) || "";
          const m = color.match(/rgba?\(([^)]+)\)/);
          if (m) {
            const parts = m[1].split(",").map((v) => parseFloat(v));
            dark = (0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2]) / 255 > 0.5;
          }
        }
      } catch {
        dark = false;
      }
      if (sample) sample.__xvdThemeSample = { at: now(), dark: dark === true };
      root.classList.toggle("xvd-dark", dark === true);
    }

    function stop(event) {
      event.preventDefault();
      event.stopPropagation();
      if (event.stopImmediatePropagation) event.stopImmediatePropagation();
    }

    function keepOpen(element) {
      for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "touchstart", "touchend"]) {
        element.addEventListener(type, (event) => event.stopPropagation(), true);
      }
    }

    function closeMenu(menuEl) {
      try {
        const init = { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true, cancelable: true };
        const openMenu = menuEl || (doc.querySelector && doc.querySelector("[role='menu'], [data-share-menu]"));
        const targets = [openMenu, doc.activeElement, doc.body, doc, win].filter(Boolean);
        const seen = new Set();
        for (const tgt of targets) {
          if (seen.has(tgt) || typeof tgt.dispatchEvent !== "function") continue;
          seen.add(tgt);
          tgt.dispatchEvent(new KeyboardEvent("keydown", init));
          tgt.dispatchEvent(new KeyboardEvent("keyup", init));
        }
        const mask = doc.querySelector && doc.querySelector("[data-testid='mask']");
        if (mask && typeof mask.click === "function") mask.click();
      } catch {
        /* ignore */
      }
    }

    // 复制图片、图片下载图标（24x24，显示为 18.75px）。
    const COPY_ICON =
      "M19.5 3h-11C7.12 3 6 4.12 6 5.5V7H4.5C3.12 7 2 8.12 2 9.5v9C2 19.88 3.12 21 4.5 21h9c1.38 0 2.5-1.12 2.5-2.5V17h3.5c1.38 0 2.5-1.12 2.5-2.5v-9C22 4.12 20.88 3 19.5 3zM14 18.5c0 .28-.22.5-.5.5h-9c-.28 0-.5-.22-.5-.5v-9c0-.28.22-.5.5-.5H6v5.5C6 15.88 7.12 17 8.5 17H14v1.5zm6-4c0 .28-.22.5-.5.5h-11c-.28 0-.5-.22-.5-.5v-9c0-.28.22-.5.5-.5h11c.28 0 .5.22.5.5v9z";
    const IMAGE_ICON =
      "M19.75 2H4.25C3.01 2 2 3.01 2 4.25v15.5C2 20.99 3.01 22 4.25 22h15.5c1.24 0 2.25-1.01 2.25-2.25V4.25C22 3.01 20.99 2 19.75 2zM4.25 3.5h15.5c.41 0 .75.34.75.75v9.68l-3.2-3.2c-.78-.78-2.05-.78-2.83 0l-2.72 2.72-4.22-4.22c-.78-.78-2.05-.78-2.83 0L3.5 10.44V4.25c0-.41.34-.75.75-.75zm-.75 16.25v-7.19l2.26-2.26c.2-.2.51-.2.71 0l7.22 7.22 1.49 1.48H4.25c-.41 0-.75-.34-.75-.75v-.5zm16.25.75h-2.24l-4.7-4.7 2.72-2.72c.2-.2.51-.2.71 0l3.51 3.51v3.16c0 .41-.34.75-.75.75zM9.25 9.5c-.97 0-1.75-.78-1.75-1.75S8.28 6 9.25 6s1.75.78 1.75 1.75S10.22 9.5 9.25 9.5z";

    function buildPhotoItem(doc, menu, trigger, mode) {
      const root = doc.createElement("div");
      root.className = "xvd-root xvd-photo-root notranslate";
      root.setAttribute("translate", "no");
      root.dataset.xvdKind = mode;

      const item = doc.createElement("div");
      item.className = "xvd-menu-item";
      item.setAttribute("role", "menuitem");
      item.setAttribute("tabindex", "0");

      const iconWrap = doc.createElement("div");
      iconWrap.className = "xvd-menu-icon-wrap";
      iconWrap.appendChild(svgIcon(doc, mode === "copy" ? COPY_ICON : IMAGE_ICON, "xvd-menu-icon"));

      const text = doc.createElement("div");
      text.className = "xvd-menu-text";
      text.textContent = mode === "copy" ? t("copyImage") : t("downloadImage");

      const chevronWrap = doc.createElement("div");
      chevronWrap.className = "xvd-menu-chevron-wrap";
      chevronWrap.appendChild(svgIcon(doc, CHEVRON_ICON, "xvd-menu-chevron"));
      chevronWrap.hidden = true;

      item.append(iconWrap, text, chevronWrap);

      const panel = doc.createElement("div");
      panel.className = "xvd-panel xvd-photo-panel";
      panel.setAttribute("role", "group");
      panel.setAttribute("aria-label", mode === "copy" ? t("pickCopy") : t("pickDownload"));
      panel.hidden = true;

      const status = doc.createElement("div");
      status.className = "xvd-photo-status";
      status.hidden = true;

      root.append(item, panel, status);

      const sample = nativeItems(menu)[0] || null;
      adoptNativeStyles(item, sample);
      markTheme(root, sample || menuRoot(menu));

      const state = { trigger, mode, expanded: false, busy: false };
      root.__xvdState = state;
      keepOpen(root);

      // v1.4.2：「下载图片」单击直接下载这条推文的全部原图，不再展开子菜单。
      const activate = (event) => {
        stop(event);
        const photos = (state.trigger && state.trigger.photos) || [];
        if (!photos.length) return;
        void downloadPhotos(root, photos);
      };
      item.addEventListener("click", activate, true);
      item.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") activate(event);
      }, true);
      return root;
    }

    function refreshPhotoItem(root) {
      const chevron = root.querySelector(".xvd-menu-chevron-wrap");
      const item = root.querySelector(".xvd-menu-item");
      if (chevron && !chevron.hidden) chevron.hidden = true;
      if (item && typeof item.removeAttribute === "function") {
        if (item.hasAttribute && item.hasAttribute("aria-haspopup")) item.removeAttribute("aria-haspopup");
        if (item.hasAttribute && item.hasAttribute("aria-expanded")) item.removeAttribute("aria-expanded");
      }
    }

    function photoStatus(root, message, isError) {
      const status = root.querySelector(".xvd-photo-status");
      if (!status) return;
      status.hidden = false;
      status.className = isError ? "xvd-photo-status xvd-status xvd-status-error" : "xvd-photo-status xvd-status";
      status.setAttribute("role", "status");
      status.textContent = message;
    }

    function closeLater(root, ms) {
      win.setTimeout(() => {
        if (root.isConnected) closeMenu();
      }, ms);
    }

    async function dataUrlToPngBlob(dataUrl) {
      const str = String(dataUrl || "");
      const comma = str.indexOf(",");
      if (comma < 0) throw new Error("dataUrl");
      let blob;
      if (typeof fetch === "function") {
        try {
          blob = await fetch(str).then((r) => r.blob());
        } catch {
          blob = null;
        }
      }
      if (!blob) {
        const mime = (str.slice(5, comma).split(";")[0] || "image/jpeg").toLowerCase();
        const binary = atob(str.slice(comma + 1));
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        blob = new Blob([bytes], { type: mime });
      }
      if (blob.type === "image/png") return blob;
      const bitmap = await createImageBitmap(blob);
      try {
        if (typeof OffscreenCanvas !== "undefined") {
          const off = new OffscreenCanvas(bitmap.width, bitmap.height);
          const ctx = off.getContext("2d");
          if (ctx) {
            ctx.drawImage(bitmap, 0, 0);
            return await off.convertToBlob({ type: "image/png" });
          }
        }
        const canvas = doc.createElement("canvas");
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("canvas");
        ctx.drawImage(bitmap, 0, 0);
        return await new Promise((resolve, reject) =>
          canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("png"))), "image/png")
        );
      } finally {
        if (bitmap && bitmap.close) bitmap.close();
      }
    }

    async function copyPhoto(root, photo) {
      const state = root.__xvdState;
      if (state.busy) return;
      state.busy = true;
      try {
        if (!navigator.clipboard || typeof navigator.clipboard.write !== "function" || typeof ClipboardItem === "undefined") {
          throw new Error("clipboard");
        }
        // 先在点击事件内调用 clipboard.write，并把 PNG 以 Promise 传入，避免等待网络后失去用户操作授权。
        const pngPromise = fetchPhotoCached(photo.url).then((res) => {
          if (!res || !res.ok || !res.dataUrl) throw new Error((res && res.message) || "fetch");
          return dataUrlToPngBlob(res.dataUrl);
        });
        const writePromise = navigator.clipboard.write([new ClipboardItem({ "image/png": pngPromise })]);
        closeMenu(); // 同帧先关菜单，不卡 1 帧
        await writePromise;
        showNativeToast(t("copiedImage"), false);
      } catch (error) {
        let message = t("copyImageFail");
        try {
          const r = await fetchPhotoCached(photo.url);
          if (r && !r.ok && r.message) message = r.message;
        } catch {
          /* 保留默认提示 */
        }
        showNativeToast(message, true);
      } finally {
        state.busy = false;
      }
    }

    async function downloadPhotos(root, photos) {
      const state = root.__xvdState;
      if (state.busy) return;
      state.busy = true;
      const status = state.trigger.status || {};
      // 立刻收起菜单，后台静默下载，完成用原生 toast 反馈。
      closeMenu();
      let response;
      try {
        response = await runtime.sendMessage({
          type: "xvd-download-photo",
          tweetId: status.id,
          screenName: status.screenName,
          uiLang: uiLang,
          folder: photos.length >= 2,
          photos: photos.map((p) => ({ url: p.url, filename: p.filename, index: p.index })),
        });
      } catch {
        response = { ok: false, message: t("noResponse") };
      }
      state.busy = false;
      if (response && response.ok) {
        showNativeToast(t("downloadStarted"), false);
      } else {
        showNativeToast((response && response.message) || t("downloadFail"), true);
      }
    }

    function setPhotoExpanded(root, expanded) {
      const state = root.__xvdState;
      const photos = state.trigger.photos || [];
      const panel = root.querySelector(".xvd-photo-panel");
      const item = root.querySelector(".xvd-menu-item");
      state.expanded = expanded;
      item.classList.toggle("xvd-expanded", expanded);
      item.setAttribute("aria-expanded", expanded ? "true" : "false");
      panel.hidden = !expanded;
      if (!expanded) return;
      panel.textContent = "";
      const d = panel.ownerDocument;
      const addRow = (label, meta, thumb, onChoose, strong) => {
        const row = d.createElement("div");
        row.className = strong ? "xvd-option xvd-photo-option xvd-photo-all" : "xvd-option xvd-photo-option";
        row.setAttribute("role", "menuitem");
        row.setAttribute("tabindex", "0");
        if (thumb) {
          const img = d.createElement("img");
          img.className = "xvd-photo-thumb";
          img.alt = "";
          img.src = thumb;
          row.appendChild(img);
        }
        const left = d.createElement("span");
        left.className = "xvd-option-quality";
        left.textContent = label;
        row.appendChild(left);
        if (meta) {
          const right = d.createElement("span");
          right.className = "xvd-option-meta";
          right.textContent = meta;
          row.appendChild(right);
        }
        const go = (event) => {
          stop(event);
          onChoose();
        };
        row.addEventListener("click", go, true);
        row.addEventListener("keydown", (event) => {
          if (event.key === "Enter" || event.key === " ") go(event);
        }, true);
        panel.appendChild(row);
      };
      if (state.mode === "download") {
        addRow(t("downloadAll", { n: photos.length }), t("original"), null, () => void downloadPhotos(root, photos), true);
      }
      photos.forEach((photo, i) => {
        const meta = [photo.quoted ? t("quoted") : "", photo.width && photo.height ? `${photo.width}×${photo.height}` : ""]
          .filter(Boolean)
          .join(" · ");
        const thumb = photo.key ? `https://pbs.twimg.com/media/${photo.key}?format=${photo.format || "jpg"}&name=thumb` : null;
        addRow(t("imageN", { n: i + 1 }), meta, thumb, () => {
          if (state.mode === "copy") void copyPhoto(root, photo);
          else void downloadPhotos(root, [photo]);
        });
      });
    }

    function buildItem(doc, menu, trigger) {
      const root = doc.createElement("div");
      root.className = "xvd-root notranslate";
      root.setAttribute("translate", "no");
      root.dataset.xvdKind = "video";

      const item = doc.createElement("div");
      item.className = "xvd-menu-item";
      item.setAttribute("role", "menuitem");
      item.setAttribute("tabindex", "0");
      item.setAttribute("aria-haspopup", "true");
      item.setAttribute("aria-expanded", "false");

      const iconWrap = doc.createElement("div");
      iconWrap.className = "xvd-menu-icon-wrap";
      iconWrap.appendChild(svgIcon(doc, DOWNLOAD_ICON, "xvd-menu-icon"));

      const text = doc.createElement("div");
      text.className = "xvd-menu-text";
      text.textContent = t("downloadVideo");

      const chevronWrap = doc.createElement("div");
      chevronWrap.className = "xvd-menu-chevron-wrap";
      chevronWrap.appendChild(svgIcon(doc, CHEVRON_ICON, "xvd-menu-chevron"));

      item.append(iconWrap, text, chevronWrap);

      const panel = doc.createElement("div");
      panel.className = "xvd-panel";
      panel.setAttribute("role", "group");
      panel.setAttribute("aria-label", t("pickQuality"));
      panel.hidden = true;

      root.append(item, panel);

      const sample = nativeItems(menu)[0] || null;
      adoptNativeStyles(item, sample);
      markTheme(root, sample || menuRoot(menu));

      const state = { trigger, expanded: false, loaded: false };
      root.__xvdState = state;

      keepOpen(root);

      const toggle = (event) => {
        stop(event);
        setExpanded(root, !state.expanded);
      };
      item.addEventListener("click", toggle, true);
      item.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") toggle(event);
        else if (event.key === "ArrowRight" && !state.expanded) toggle(event);
        else if (event.key === "ArrowLeft" && state.expanded) toggle(event);
      }, true);
      return root;
    }

    function showMessage(panel, message, isError) {
      panel.textContent = "";
      const row = panel.ownerDocument.createElement("div");
      row.className = isError ? "xvd-status xvd-status-error" : "xvd-status";
      row.setAttribute("role", "status");
      row.textContent = message;
      panel.appendChild(row);
    }

    function renderVariants(root, result) {
      const panel = root.querySelector(".xvd-panel");
      const state = root.__xvdState;
      if (!result || result.ok !== true) {
        showMessage(panel, (result && result.message) || t("videoReadFail"), true);
        return;
      }
      const videos = Array.isArray(result.videos) ? result.videos.filter((video) => video.options && video.options.length) : [];
      if (!videos.length) {
        showMessage(panel, t("noVideo"), true);
        return;
      }
      const doc = panel.ownerDocument;
      panel.textContent = "";
      const showTitles = videos.length > 1;
      for (const video of videos) {
        if (showTitles) {
          const title = doc.createElement("div");
          title.className = "xvd-group-title";
          title.textContent = video.title || t("video");
          panel.appendChild(title);
        }
        video.options.forEach((option, index) => {
          const row = doc.createElement("div");
          row.className = "xvd-option";
          row.setAttribute("role", "menuitem");
          row.setAttribute("tabindex", "0");

          const left = doc.createElement("span");
          left.className = "xvd-option-quality";
          // v1.4.3：只显示清晰度标签（1080p / 720p…），去掉分辨率与码率小字。
          left.textContent = option.quality || option.label || "MP4";
          row.appendChild(left);
          if (index === 0 && video.options.length > 1) {
            const tag = doc.createElement("span");
            tag.className = "xvd-option-tag";
            tag.textContent = t("highest");
            row.appendChild(tag);
          }
          row.title = option.filename || "";

          const choose = async (event) => {
            stop(event);
            if (state.busy) return;
            state.busy = true;
            row.classList.add("xvd-option-busy");
            closeMenu(); // Frame-0：点清晰度立刻关菜单
            let response;
            try {
              const stStatus = (state.trigger && state.trigger.status) || {};
              response = await runtime.sendMessage({
                type: "xvd-download-variant",
                tweetId: stStatus.id,
                screenName: stStatus.screenName,
                url: option.url,
                uiLang,
              });
            } catch {
              response = { ok: false, message: t("noResponse") };
            }
            state.busy = false;
            if (response && response.ok) {
              const q = response.quality ? (uiLang === "en" ? " (" + response.quality + ")" : "（" + response.quality + "）") : "";
              showNativeToast(t("downloadStartedQ", { q: q }), false);
            } else {
              showNativeToast((response && response.message) || t("downloadFail"), true);
            }
          };
          row.addEventListener("click", choose, true);
          row.addEventListener("keydown", (event) => {
            if (event.key === "Enter" || event.key === " ") void choose(event);
          }, true);
          panel.appendChild(row);
        });
      }
    }

    function setExpanded(root, expanded) {
      const state = root.__xvdState;
      const item = root.querySelector(".xvd-menu-item");
      const panel = root.querySelector(".xvd-panel");
      state.expanded = expanded;
      item.setAttribute("aria-expanded", expanded ? "true" : "false");
      item.classList.toggle("xvd-expanded", expanded);
      panel.hidden = !expanded;
      if (!expanded) return;
      const status = state.trigger.status;
      if (!status || !status.id) {
        showMessage(panel, t("noId"), true);
        return;
      }
      const entry = prefetch(status);
      if (entry.result) {
        renderVariants(root, entry.result);
        return;
      }
      showMessage(panel, t("readingQualities"), false);
      entry.promise?.then((result) => {
        if (root.isConnected && state.expanded) renderVariants(root, result);
      });
    }

    function candidateMenus() {
      const menus = new Set();
      for (const menu of doc.querySelectorAll("[data-share-menu]")) {
        menus.add(menu.matches("[role='menu']") ? menu : menu.querySelector("[role='menu']") || menu);
      }
      for (const menu of doc.querySelectorAll("[role='menu']")) menus.add(menu);
      for (const dropdown of doc.querySelectorAll("[data-testid='Dropdown']")) {
        if (!dropdown.querySelector("[role='menu']")) menus.add(dropdown);
      }
      const visible = [...menus].filter((menu) => menu.isConnected !== false && isVisible(menu));
      // 嵌套菜单去重：外层容器与内层 [role="menu"] 同时命中时，仅保留实际承载原生项的内层。
      return visible.filter((menu) => !visible.some((other) => other !== menu && menu.contains(other) && nativeItems(other).length > 0));
    }

    function isVisible(el) {
      if (!el || el.hidden) return false;
      if (el.getAttribute("aria-hidden") === "true") return false;
      if (win && typeof win.getComputedStyle === "function") {
        try {
          const cs = win.getComputedStyle(el);
          if (cs && (cs.display === "none" || cs.visibility === "hidden")) return false;
        } catch {
          return true;
        }
      }
      return true;
    }

    // 把「下载视频」放进原生项目所在的列表容器（新版 X 的菜单项目外面包了一层滚动容器）。
    function insertionContainer(menu) {
      const items = nativeItems(menu);
      if (!items.length) return null;
      const menuBox = menuRoot(menu);
      const hasNativeItem = (el) =>
        !el.classList.contains("xvd-root") &&
        (el.matches("[role='menuitem']") || [...el.querySelectorAll("[role='menuitem']")].some((m) => !m.closest(".xvd-root")));
      const countItemChildren = (el) => [...el.children].filter(hasNativeItem).length;
      let node = items[items.length - 1].parentElement;
      // 优先使用原生项的直接父容器（如新版 X 滚动容器内的列表 div），避免爬出滚动容器导致注入到菜单外层。
      if (node && countItemChildren(node) >= 2) return node;
      while (node && node !== menu && node !== menuBox) {
        const parent = node.parentElement;
        if (!parent) break;
        if (countItemChildren(parent) >= 2 || parent === menu || parent.getAttribute("role") === "menu") return parent;
        node = parent;
      }
      return node && (node === menu || node === menuBox) ? node : items[items.length - 1].parentElement || menu;
    }

    function triggerFromButton(button) {
      const hit = button && shareButtonFrom(button);
      if (!hit) return null;
      return {
        article: hit.article,
        button: hit.button,
        status: statusFromArticle(hit.article),
        hasVideo: articleHasVideo(hit.article),
        at: now(),
      };
    }

    function mainArticleOnStatusPage() {
      const fromUrl = statusFromLocation();
      if (!fromUrl) return null;
      const arts = [...doc.querySelectorAll("article")];
      const main = arts.find((a) => {
        const st = statusFromArticle(a);
        return st && st.id === fromUrl.id;
      }) || arts[0];
      return { article: main || null, status: fromUrl };
    }

    // 不依赖点击记录，直接从菜单本身推回是哪一条推文。
    function resolveTrigger(menu) {
      const owner = menuOwnerButton(menu);
      const fromOwner = triggerFromButton(owner);
      if (fromOwner) return fromOwner;
      const recent = pending && now() - pending.at <= SHARE_WINDOW_MS ? pending : null;
      if (recent) {
        if (recent.article && recent.article.isConnected !== false) {
          const fresh = statusFromArticle(recent.article);
          if (fresh && fresh.id) recent.status = fresh;
        }
        return recent;
      }
      const expanded = triggerFromButton(expandedShareButton());
      if (expanded) return expanded;
      if (otherPopup && now() - otherPopup.at <= SHARE_WINDOW_MS) return null;
      const main = mainArticleOnStatusPage();
      if (main) {
        return {
          article: main.article,
          button: null,
          status: main.status,
          hasVideo: main.article ? articleHasVideo(main.article) : false,
          at: now(),
        };
      }
      return null;
    }

    // 把同一条推文的触发数据合并保存，避免每次扫描都重新判断。
    const triggerStates = new Map();

    function stateFor(trigger) {
      const id = trigger.status.id;
      let st = triggerStates.get(id);
      if (!st || (trigger.article && st.article !== trigger.article && trigger.article.isConnected)) {
        st = { ...(st || {}), ...trigger };
        triggerStates.set(id, st);
      } else {
        if (trigger.article) st.article = trigger.article;
        if (trigger.status) st.status = trigger.status;
      }
      if (triggerStates.size > 50) triggerStates.delete(triggerStates.keys().next().value);
      return st;
    }

    function mergePhotos(domPhotos, remotePhotos, status) {
      const out = [];
      const seen = new Set();
      for (const p of domPhotos || []) {
        if (seen.has(p.key)) continue;
        seen.add(p.key);
        out.push({ ...p });
      }
      for (const p of remotePhotos || []) {
        if (!p || !p.key) continue;
        if (seen.has(p.key)) {
          const hit = out.find((x) => x.key === p.key);
          if (hit) {
            hit.width = hit.width || p.width;
            hit.height = hit.height || p.height;
            if (p.url) hit.url = p.url;
            if (p.filename) hit.filename = p.filename;
          }
          continue;
        }
        seen.add(p.key);
        out.push({ ...p });
      }
      const author = String((status && status.screenName) || "x").replace(/[^A-Za-z0-9_]/g, "_") || "x";
      const id = (status && status.id) || "post";
      out.forEach((p, i) => {
        p.index = i;
        if (!p.filename) p.filename = `${author}_${id}_photo${i + 1}.${p.ext || "jpg"}`;
      });
      return out;
    }

    // ---- v1.4.0：复制全文 / 导出推文 ----

    const TEXT_ICON =
      "M14 2H6C4.9 2 4 2.9 4 4v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8l-6-6zm4 18H6V4h7v5h5v11zM8 12h8v2H8v-2zm0 4h8v2H8v-2zm0-8h3v2H8V8z";
    const EXPORT_ICON =
      "M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm0 12H4V8h16v10zm-8-1l4-4h-2.5v-3h-3v3H8l4 4z";
    const SUBS_ICON =
      "M19.5 4h-15C3.12 4 2 5.12 2 6.5v11C2 18.88 3.12 20 4.5 20h15c1.38 0 2.5-1.12 2.5-2.5v-11C22 5.12 20.88 4 19.5 4zm.5 13.5c0 .28-.22.5-.5.5h-15c-.28 0-.5-.22-.5-.5v-11c0-.28.22-.5.5-.5h15c.28 0 .5.22.5.5v11zM6 13h4v2H6v-2zm6 0h6v2h-6v-2zm-6-3h8v2H6v-2zm10 0h2v2h-2v-2z";

    function postApi() {
      return globalThis.XVDPost || null;
    }

    function zipApi() {
      return globalThis.XVDZip || null;
    }

    function plainLength(post) {
      try {
        return postApi().renderMarkdown(post).length;
      } catch {
        return 0;
      }
    }

    // 时间轴上折叠的长推文、或只有预览卡的 X 文章：通过公开 FxTwitter 接口极速补全完整内容。
    async function resolveFullPost(st) {
      const api = postApi();
      if (!api) return null;
      const article = st.article && st.article.isConnected !== false ? st.article : null;
      const status = st.status;
      let post = article ? api.extractPost(article, status) : null;
      const quotedOf = (p) => ((p && p.blocks) || []).find((b) => b.t === "quoteTweet") || null;
      const quotedIncomplete = (p) => {
        const q = quotedOf(p);
        return !!(q && (q.partialArticle || q.truncated));
      };
      const incomplete = (p) => !p || p.truncated || p.partialArticle || quotedIncomplete(p) || (p.kind !== "article" && !p.blocks.length);
      if (incomplete(post) && status && status.id && api.mergeFxPost) {
        try {
          const res = await runtime.sendMessage({ type: "fetch-full-post", tweetId: status.id, screenName: status.screenName || "" });
          if (res && res.ok && res.tweet) {
            const merged = api.mergeFxPost(post, res.tweet);
            if (merged) post = merged;
          }
        } catch {
          /* 接口不可用时立刻退回页面内容，不再白等 */
        }
      }
      return post;
    }

    function actionStatus(root, message, isError) {
      let status = root.querySelector(".xvd-action-status");
      if (!status) {
        status = doc.createElement("div");
        root.appendChild(status);
      }
      status.hidden = false;
      status.className = isError ? "xvd-action-status xvd-status xvd-status-error" : "xvd-action-status xvd-status";
      status.setAttribute("role", "status");
      status.textContent = message;
    }

    function buildActionItem(menu, st, kind) {
      const root = doc.createElement("div");
      root.className = "xvd-root xvd-action-root notranslate";
      root.setAttribute("translate", "no");
      root.dataset.xvdKind = kind;

      const item = doc.createElement("div");
      item.className = "xvd-menu-item";
      item.setAttribute("role", "menuitem");
      item.setAttribute("tabindex", "0");

      const iconWrap = doc.createElement("div");
      iconWrap.className = "xvd-menu-icon-wrap";
      iconWrap.appendChild(svgIcon(doc, kind === "copytext" ? TEXT_ICON : EXPORT_ICON, "xvd-menu-icon"));

      const text = doc.createElement("div");
      text.className = "xvd-menu-text";
      text.textContent = kind === "copytext" ? t("copyFull") : t("exportPost");
      item.append(iconWrap, text);
      root.appendChild(item);

      const sample = nativeItems(menu)[0] || null;
      adoptNativeStyles(item, sample);
      markTheme(root, sample || menuRoot(menu));

      const state = { trigger: st, busy: false };
      root.__xvdState = state;
      keepOpen(root);

      const activate = (event) => {
        stop(event);
        if (kind === "copytext") void copyFullText(root);
        else void exportPost(root);
      };
      item.addEventListener("click", activate, true);
      item.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") activate(event);
      }, true);
      return root;
    }

    function legacyCopy(text) {
      const parent = doc.body || doc.documentElement;
      if (!parent) return false;
      const area = doc.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      parent.appendChild(area);
      area.select();
      let ok = false;
      try {
        ok = doc.execCommand("copy");
      } catch {
        ok = false;
      }
      area.remove();
      return ok;
    }

    async function copyFullText(root) {
      const state = root.__xvdState;
      if (state.busy) return;
      state.busy = true;
      const api = postApi();
      let slowTimer = 0;
      const menuEl = root.closest && root.closest("[role='menu'], [data-share-menu]");
      try {
        if (!api) throw new Error("module");
        // v1.5.1：不在菜单里插「正在整理全文…」，点击当帧立刻关菜单；仅当极少数长文耗时超过 350ms 时用底部原生轻提示过渡。
        const readyPost = state.trigger && state.trigger.fullPost && now() - state.trigger.fullAt < 30000 ? state.trigger.fullPost : null;
        const postPromise = readyPost ? Promise.resolve(readyPost) : warmFullPost(state.trigger, false);
        if (!readyPost && win && win.setTimeout) {
          slowTimer = win.setTimeout(() => showNativeToast(t("preparingText"), false), 350);
        }
        let post = readyPost;
        let written = false;
        const clip = win.navigator.clipboard;
        const ClipItem = win.ClipboardItem;
        if (clip && typeof clip.write === "function" && typeof ClipItem === "function") {
          try {
            let writePromise;
            if (readyPost) {
              const htmlBlob = new Blob([api.renderHtml(readyPost, { uiLang })], { type: "text/html" });
              const plain = api.renderPlainText ? api.renderPlainText(readyPost, { uiLang }) : api.renderMarkdown(readyPost, { uiLang });
              const textBlob = new Blob([plain], { type: "text/plain" });
              writePromise = clip.write([new ClipItem({ "text/html": htmlBlob, "text/plain": textBlob })]);
            } else {
              const htmlPromise = postPromise.then((p) => {
                if (!p) throw new Error("post");
                return new Blob([api.renderHtml(p, { uiLang })], { type: "text/html" });
              });
              const textPromise = postPromise.then((p) => {
                if (!p) throw new Error("post");
                return new Blob([api.renderPlainText ? api.renderPlainText(p, { uiLang }) : api.renderMarkdown(p, { uiLang })], { type: "text/plain" });
              });
              htmlPromise.catch(() => {});
              textPromise.catch(() => {});
              writePromise = clip.write([new ClipItem({ "text/html": htmlPromise, "text/plain": textPromise })]);
            }
            closeMenu(menuEl); // Frame-0：立刻关闭分享菜单
            await writePromise;
            written = true;
          } catch {
            written = false;
            closeMenu(menuEl);
          }
        } else {
          closeMenu(menuEl);
        }
        if (!post) post = await postPromise;
        if (slowTimer && win && win.clearTimeout) {
          win.clearTimeout(slowTimer);
          slowTimer = 0;
        }
        if (!post) throw new Error("post");
        const plainText = api.renderPlainText ? api.renderPlainText(post, { uiLang }) : api.renderMarkdown(post, { uiLang });
        if (!written) {
          if (clip && typeof clip.writeText === "function") {
            try {
              await clip.writeText(plainText);
              written = true;
            } catch {
              written = false;
            }
          }
          if (!written) written = legacyCopy(plainText);
        }
        if (!written) throw new Error("clipboard");
        let message = t("copiedPost");
        if (post.truncated) message = t("copiedPostTruncated");
        else if (post.partialArticle) message = t("copiedArticlePreview");
        showNativeToast(message, false);
      } catch (error) {
        if (slowTimer && win && win.clearTimeout) win.clearTimeout(slowTimer);
        const msg = error && error.message === "post" ? t("postReadFail") : t("clipboardFail");
        showNativeToast(msg, true);
      } finally {
        state.busy = false;
      }
    }

    function baseName(post, status) {
      const handle = String((post && post.author && post.author.handle) || (status && status.screenName) || "x").replace(/[^A-Za-z0-9_]/g, "_") || "x";
      const id = String((status && status.id) || (post && post.id) || "post").replace(/\D/g, "") || "post";
      return handle + "_" + id;
    }

    function dataUrlToBytes(dataUrl) {
      const comma = String(dataUrl || "").indexOf(",");
      if (comma < 0) throw new Error("dataUrl");
      const mime = (dataUrl.slice(5, comma).split(";")[0] || "").toLowerCase();
      const binary = atob(dataUrl.slice(comma + 1));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return { bytes, mime };
    }

    function extFromMime(mime, fallback) {
      if (mime === "image/png") return "png";
      if (mime === "image/webp") return "webp";
      if (mime === "image/gif") return "gif";
      if (mime === "image/jpeg" || mime === "image/jpg") return "jpg";
      return fallback || "jpg";
    }

    function saveBlob(blob, filename) {
      const parent = doc.body || doc.documentElement;
      if (!parent) return;
      const url = URL.createObjectURL(blob);
      const a = doc.createElement("a");
      a.href = url;
      a.download = filename;
      a.style.display = "none";
      parent.appendChild(a);
      a.click();
      a.remove();
      if (win && win.setTimeout) win.setTimeout(() => URL.revokeObjectURL(url), 60000);
    }

    async function exportPost(root) {
      const state = root.__xvdState;
      if (state.busy) return;
      state.busy = true;
      const api = postApi();
      let slowTimer = 0;
      const menuEl = root.closest && root.closest("[role='menu'], [data-share-menu]");
      try {
        if (!api) throw new Error("module");
        closeMenu(menuEl); // Frame-0：立刻关闭菜单，导出在后台进行，不在菜单内残留状态文字
        if (win && win.setTimeout) {
          slowTimer = win.setTimeout(() => showNativeToast(t("preparing"), false), 350);
        }
        const readyPost = state.trigger && state.trigger.fullPost && now() - state.trigger.fullAt < 30000 ? state.trigger.fullPost : null;
        const post = readyPost || (await warmFullPost(state.trigger, true));
        if (!post) throw new Error("post");
        const base = baseName(post, state.trigger.status);
        const images = post.images || [];
        if (!images.length) {
          if (slowTimer && win && win.clearTimeout) {
            win.clearTimeout(slowTimer);
            slowTimer = 0;
          }
          const md = api.renderMarkdown(post, { frontmatter: true, uiLang });
          saveBlob(new Blob([md], { type: "text/markdown;charset=utf-8" }), base + ".md");
          const msg = post.truncated || post.partialArticle ? t("exportedMdPartial") : t("exportedPost");
          showNativeToast(msg, false);
          return;
        }
        const zip = zipApi();
        if (!zip) throw new Error("module");
        const entries = [];
        const imageMap = new Map();
        const failed = [];
        // v1.5.1：直接复用菜单打开时已预取的图片缓存（并发 6 路），多图导出几乎秒出。
        const CONCURRENCY = 6;
        const results = new Array(images.length);
        let next = 0;
        async function worker() {
          while (next < images.length) {
            const i = next++;
            const img = images[i];
            let res = null;
            try {
              res = await fetchPhotoCached(img.url);
            } catch {
              res = null;
            }
            results[i] = { img, res };
          }
        }
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, images.length) }, () => worker()));
        if (slowTimer && win && win.clearTimeout) {
          win.clearTimeout(slowTimer);
          slowTimer = 0;
        }
        for (let i = 0; i < results.length; i++) {
          const { img, res } = results[i] || {};
          if (!img || !res || !res.ok || !res.dataUrl) {
            if (img) failed.push(img);
            continue;
          }
          let decoded;
          try {
            decoded = dataUrlToBytes(res.dataUrl);
          } catch {
            failed.push(img);
            continue;
          }
          const { bytes, mime } = decoded;
          const ext = extFromMime(mime, img.ext);
          const name = "images/" + String(i + 1).padStart(2, "0") + "." + ext;
          entries.push({ name, data: bytes });
          imageMap.set(img.key, "./" + name);
        }
        const md = api.renderMarkdown(post, { frontmatter: true, imageMap, uiLang });
        entries.unshift({ name: base + ".md", data: md });
        const bytes = zip.createZip(entries);
        saveBlob(new Blob([bytes], { type: "application/zip" }), base + ".zip");
        const count = entries.length - 1;
        let message = t("exportedImages", { n: count });
        if (failed.length) message = t("exportedImagesFailed", { n: count, f: failed.length });
        else message = t("exportedPost");
        showNativeToast(message, failed.length > 0 && count === 0);
      } catch (error) {
        if (slowTimer && win && win.clearTimeout) win.clearTimeout(slowTimer);
        const msg = error && error.message === "post" ? t("postReadFail") : t("exportFail");
        showNativeToast(msg, true);
      } finally {
        state.busy = false;
      }
    }

    function warmFullPost(st, prefetchImages = true) {
      if (!st) return Promise.resolve(null);
      if (st.fullPromise && now() - st.fullAt < 30000) {
        if (prefetchImages && st.fullPost && !st.imagesWarmed && Array.isArray(st.fullPost.images) && st.fullPost.images.length) {
          st.imagesWarmed = true;
          for (const img of st.fullPost.images.slice(0, 6)) if (img && img.url) prefetchPhoto(img.url);
        }
        return st.fullPromise;
      }
      st.fullAt = now();
      st.fullPost = null;
      st.imagesWarmed = false;
      const p = resolveFullPost(st)
        .then((post) => {
          if (st.fullPromise === p) {
            if (!post) {
              st.fullPromise = null;
            } else {
              st.fullPost = post;
              if (prefetchImages && Array.isArray(post.images) && post.images.length) {
                st.imagesWarmed = true;
                for (const img of post.images.slice(0, 6)) if (img && img.url) prefetchPhoto(img.url);
              }
            }
          }
          return post;
        })
        .catch(() => {
          if (st.fullPromise === p) st.fullPromise = null;
          return null;
        });
      st.fullPromise = p;
      return p;
    }

    function subsApi() {
      return globalThis.__XVD_SUBS || null;
    }

    function buildSubsItem(menu, st, kind) {
      const root = doc.createElement("div");
      root.className = "xvd-root xvd-action-root xvd-subs-root notranslate";
      root.setAttribute("translate", "no");
      root.dataset.xvdKind = kind;
      const item = doc.createElement("div");
      item.className = "xvd-menu-item";
      item.setAttribute("role", "menuitem");
      item.setAttribute("tabindex", "0");
      const iconWrap = doc.createElement("div");
      iconWrap.className = "xvd-menu-icon-wrap";
      iconWrap.appendChild(svgIcon(doc, kind === "subs" ? SUBS_ICON : DOWNLOAD_ICON, "xvd-menu-icon"));
      const text = doc.createElement("div");
      text.className = "xvd-menu-text";
      item.append(iconWrap, text);
      root.appendChild(item);
      const sample = nativeItems(menu)[0] || null;
      adoptNativeStyles(item, sample);
      markTheme(root, sample || menuRoot(menu));
      const state = { trigger: st, busy: false };
      root.__xvdState = state;
      relabelSubs(root);
      keepOpen(root);
      const activate = (event) => {
        stop(event);
        const api = subsApi();
        closeMenu();
        if (!api) return;
        const trig = state.trigger;
        if (kind === "subs") api.toggleForPost(trig.article, trig.status);
        else api.downloadSrt(trig.article, trig.status);
      };
      item.addEventListener("click", activate, true);
      item.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") activate(event);
      }, true);
      return root;
    }

    function relabelSubs(root) {
      const text = root.querySelector(".xvd-menu-text");
      if (!text) return;
      const api = subsApi();
      const st = root.__xvdState && root.__xvdState.trigger;
      if (root.dataset.xvdKind === "subs-srt") text.textContent = t("downloadSrt");
      else text.textContent = api && st && api.isShowing(st.article, st.status) ? t("subtitlesOff") : t("subtitles");
    }

    const ORDER = ["video", "subs", "subs-srt", "copy", "download", "copytext", "export"];

    function ensureItems(menu, st) {
      const container = insertionContainer(menu);
      if (!container) return;
      // 同一时间页面上只会打开一个分享菜单：整页范围去重并清理旧实例残留，杜绝任何浮层/嵌套容器导致的重复按钮。
      const existing = (kind) => {
        const all = [...doc.querySelectorAll(`.xvd-root[data-xvd-kind='${kind}']`)];
        const mine = all.filter((r) => r.__xvdState);
        const keep = mine[0] || null;
        for (const r of all) if (r !== keep) r.remove();
        return keep;
      };
      // 顺序：下载视频 → 双语字幕 → 下载双语字幕 → 下载图片 → 复制全文 → 导出推文
      if (st.showVideo) {
        let videoRoot = existing("video");
        if (!videoRoot) {
          videoRoot = buildItem(doc, menu, st);
          container.appendChild(videoRoot);
        } else {
          const prevId = videoRoot.__xvdState.trigger && videoRoot.__xvdState.trigger.status && videoRoot.__xvdState.trigger.status.id;
          const nextId = st.status && st.status.id;
          videoRoot.__xvdState.trigger = st;
          if (prevId && nextId && prevId !== nextId && videoRoot.__xvdState.expanded) setExpanded(videoRoot, false);
        }
      } else {
        for (const k of ["video", "subs", "subs-srt"]) {
          const old = existing(k);
          if (old) old.remove();
        }
      }
      const subs = subsApi();
      if (st.showVideo && subs) {
        if (!existing("subs")) container.appendChild(buildSubsItem(menu, st, "subs"));
        const hasCues = subs.hasCues(st.article, st.status);
        const srt = existing("subs-srt");
        if (hasCues && !srt) container.appendChild(buildSubsItem(menu, st, "subs-srt"));
        else if (!hasCues && srt) srt.remove();
        for (const root of doc.querySelectorAll(".xvd-subs-root")) {
          if (!root.__xvdState) continue;
          root.__xvdState.trigger = st;
          relabelSubs(root);
        }
      } else {
        for (const k of ["subs", "subs-srt"]) {
          const old = existing(k);
          if (old) old.remove();
        }
      }
      if (st.photos && st.photos.length) {
        // v1.4.2：分享菜单不再提供「复制图片」（改为右键图片 →「复制原图」）。
        const oldCopy = existing("copy");
        if (oldCopy) oldCopy.remove();
        if (!existing("download")) container.appendChild(buildPhotoItem(doc, menu, st, "download"));
        for (const root of doc.querySelectorAll(".xvd-photo-root")) {
          if (root.__xvdState) {
            root.__xvdState.trigger = st;
            refreshPhotoItem(root);
          }
        }
      } else {
        for (const k of ["copy", "download"]) {
          const old = existing(k);
          if (old) old.remove();
        }
      }
      // 复制全文、导出推文：每一条推文都显示，排在视频／图片项目之后。
      for (const kind of ["copytext", "export"]) {
        if (!existing(kind)) container.appendChild(buildActionItem(menu, st, kind));
      }
      for (const root of doc.querySelectorAll(".xvd-action-root")) {
        if (root.__xvdState) root.__xvdState.trigger = st;
      }
      // 统一收拢到 container 末尾（最后一个原生项之后），保证顺序且绝不出现在菜单顶部。
      const order = ORDER.map(existing).filter(Boolean);
      const items = nativeItems(menu);
      let lastNative = items.length ? items[items.length - 1] : null;
      while (lastNative && lastNative.parentElement && lastNative.parentElement !== container) {
        lastNative = lastNative.parentElement;
      }
      let cursor = lastNative && lastNative.parentElement === container ? lastNative : null;
      for (const el of order) {
        if (el.parentElement !== container || (cursor && cursor.nextElementSibling !== el)) {
          if (cursor) cursor.after(el);
          else container.appendChild(el);
        }
        cursor = el;
      }
    }


    // ---- v1.4.2：在 X 图片的右键菜单（「复制照片链接」）里加入「复制原图」「下载原图」 ----
    const PHOTO_CONTEXT_MENU_RE = /(copy photo link|copy image address|复制照片链接|复制图片链接|複製照片連結|複製相片連結|複製圖片連結|写真へのリンクをコピー|사진.*링크 복사)/i;
    let lastPhotoContext = null; // { photo, status, at }
    let contextToast = null;

    function photoImageFromTarget(target) {
      if (!target || !target.closest) return null;
      let img = target.closest("img");
      if (!img) {
        const holder = target.closest("[data-testid='tweetPhoto'], a[href*='/photo/']");
        img = holder ? holder.querySelector("img") : null;
      }
      if (!img) return null;
      const urls = [img.getAttribute("src") || "", img.currentSrc || ""];
      for (const part of (img.getAttribute("srcset") || "").split(",")) urls.push(part.trim().split(/\s+/)[0]);
      for (const u of urls) {
        const n = normalizePhotoUrl(u);
        if (n) return { img, photo: n };
      }
      return null;
    }

    function photoContextStatus(img) {
      const link = img.closest("a[href*='/status/']");
      const fromLink = link ? parseStatusHref(link.getAttribute("href") || "") : null;
      const article = postContainerOf(img);
      let status = fromLink;
      if (!status && article) status = statusFromArticle(article);
      if (!status) status = statusFromLocation();
      const m = link ? (link.getAttribute("href") || "").match(/\/photo\/(\d+)/) : null;
      const index = m ? Number(m[1]) - 1 : 0;
      return { status: status || {}, index: Number.isInteger(index) && index >= 0 ? index : 0 };
    }

    function recordPhotoContext(event) {
      const hit = photoImageFromTarget(event.target);
      if (!hit) {
        lastPhotoContext = null;
        return;
      }
      const info = photoContextStatus(hit.img);
      lastPhotoContext = { photo: { ...hit.photo, index: info.index }, status: info.status, at: Date.now() };
      prefetchPhoto(hit.photo.url, { png: true });
      Promise.resolve().then(() => {
        if (!torn) runScanSafe();
      });
      scheduleRetries();
    }

    function isPhotoContextMenu(menu) {
      if (menu.querySelector(".xvd-ctx-root")) return true;
      const text = menu.textContent || "";
      if (PHOTO_CONTEXT_MENU_RE.test(text)) return true;
      // v1.4.3：收窄兜底——仅在刚右键图片 ~1.5s 内、且是紧凑 1–2 项、非分享/更多/导航/无关菜单时才注入。
      if (!lastPhotoContext || Date.now() - lastPhotoContext.at > 1500) return false;
      if (menu.matches("[data-share-menu]") || menu.querySelector("[data-share-menu]")) return false;
      if (SHARE_MENU_RE.test(text) || MORE_MENU_RE.test(text)) return false;
      if (/(home|explore|notifications|messages|profile|settings|logout|首页|探索|通知|私信|设置|个人资料|個人資料|登出)/i.test(text)) return false;
      const items = nativeItems(menu);
      if (items.length < 1 || items.length > 2) return false;
      // 按菜单项文本判断（整体 textContent 可能粘成 CopyPaste），Copy/Paste 等无关项不注入。
      const labels = items.map((it) => (it.textContent || "").replace(/\s+/g, " ").trim());
      const unrelated = /^(copy|paste|cut|undo|redo|delete|select all|粘贴|貼上|剪切|剪下|撤销|復原|全选|全選)$/i;
      if (labels.some((t) => unrelated.test(t)) && !labels.some((t) => /(photo|image|照片|图片|圖片|相片|写真)/i.test(t))) return false;
      return true;
    }

    function showNativeToast(message, isError) {
      for (const old of doc.querySelectorAll(".xvd-toast")) old.remove();
      contextToast = null;
      const parent = doc.body || doc.documentElement;
      if (!parent) return;
      const toast = doc.createElement("div");
      toast.className = "xvd-toast notranslate" + (isError ? " xvd-toast-error" : "");
      toast.setAttribute("role", "status");
      toast.setAttribute("translate", "no");
      toast.textContent = message;
      parent.appendChild(toast);
      contextToast = toast;
      // 强制回流后再加 show class，触发丝滑淡入。
      void toast.offsetWidth;
      toast.classList.add("xvd-toast-show");
      const life = isError ? 2600 : 2200;
      if (win && win.setTimeout) {
        win.setTimeout(() => {
          toast.classList.remove("xvd-toast-show");
          win.setTimeout(() => {
            if (contextToast === toast) contextToast = null;
            toast.remove();
          }, 220);
        }, life);
      }
    }
    // 兼容旧名
    function showContextToast(message, isError) {
      showNativeToast(message, isError);
    }

    function buildContextItem(menu, mode) {
      const root = doc.createElement("div");
      root.className = "xvd-root xvd-ctx-root notranslate";
      root.setAttribute("translate", "no");
      root.dataset.xvdKind = mode === "copy" ? "ctx-copy" : "ctx-download";
      const item = doc.createElement("div");
      item.className = "xvd-menu-item";
      item.setAttribute("role", "menuitem");
      item.setAttribute("tabindex", "0");
      const iconWrap = doc.createElement("div");
      iconWrap.className = "xvd-menu-icon-wrap";
      iconWrap.appendChild(svgIcon(doc, mode === "copy" ? COPY_ICON : DOWNLOAD_ICON, "xvd-menu-icon"));
      const text = doc.createElement("div");
      text.className = "xvd-menu-text";
      text.textContent = mode === "copy" ? t("copyOriginal") : t("downloadOriginal");
      item.append(iconWrap, text);
      root.appendChild(item);
      const sample = nativeItems(menu)[0] || null;
      adoptNativeStyles(item, sample);
      if (sample && win && typeof win.getComputedStyle === "function") {
        try {
          const scs = win.getComputedStyle(sample);
          if (scs && (scs.display === "flex" || scs.display === "grid")) item.style.display = scs.display;
        } catch {
          /* ignore */
        }
      }
      markTheme(root, sample || menuRoot(menu));
      keepOpen(root);
      const state = { mode, busy: false, ctx: menu.__xvdCtx || null };
      root.__xvdState = state;
      const activate = (event) => {
        stop(event);
        const ctx = state.ctx || menu.__xvdCtx || null;
        if (!ctx || state.busy) return;
        if (mode === "copy") void copyContextPhoto(root, ctx);
        else void downloadContextPhoto(root, ctx);
      };
      item.addEventListener("click", activate, true);
      item.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") activate(event);
      }, true);
      return root;
    }

    async function copyContextPhoto(root, ctx) {
      const state = root.__xvdState;
      state.busy = true;
      let slowTimer = 0;
      const menuEl = root.closest && root.closest("[role='menu'], [data-share-menu]");
      try {
        if (!navigator.clipboard || typeof navigator.clipboard.write !== "function" || typeof ClipboardItem === "undefined") throw new Error("clipboard");
        const entry = prefetchPhoto(ctx.photo.url, { png: true });
        const readyBlob = entry && entry.pngBlob ? entry.pngBlob : null;
        const pngPayload = readyBlob || ensurePngBlob(entry);
        if (!readyBlob && win && win.setTimeout) {
          slowTimer = win.setTimeout(() => showNativeToast(t("preparingImage"), false), 350);
        }
        const writePromise = navigator.clipboard.write([new ClipboardItem({ "image/png": pngPayload })]);
        closeMenu(menuEl); // Frame-0：立刻关闭右键菜单
        await writePromise;
        if (slowTimer && win && win.clearTimeout) win.clearTimeout(slowTimer);
        showNativeToast(t("copiedImage"), false);
      } catch (error) {
        if (slowTimer && win && win.clearTimeout) win.clearTimeout(slowTimer);
        let message = t("copyImageFail");
        try {
          const r = await fetchPhotoCached(ctx.photo.url);
          if (r && !r.ok && r.message) message = r.message;
        } catch {
          /* 保留默认提示 */
        }
        showNativeToast(message, true);
      } finally {
        state.busy = false;
      }
    }

    async function downloadContextPhoto(root, ctx) {
      const state = root.__xvdState;
      state.busy = true;
      const status = ctx.status || {};
      const menuEl = root.closest && root.closest("[role='menu'], [data-share-menu]");
      closeMenu(menuEl); // Frame-0：先关菜单再下载
      let response;
      try {
        response = await runtime.sendMessage({
          type: "xvd-download-photo",
          tweetId: status.id,
          screenName: status.screenName,
          uiLang: uiLang,
          folder: false,
          photos: [{ url: ctx.photo.url, index: ctx.photo.index }],
        });
      } catch {
        response = { ok: false, message: t("noResponse") };
      }
      state.busy = false;
      if (response && response.ok) {
        showNativeToast(t("downloadStarted"), false);
      } else {
        showNativeToast((response && response.message) || t("downloadFail"), true);
      }
    }

    function ensurePhotoContextItems(menu) {
      if (lastPhotoContext && Date.now() - lastPhotoContext.at < 5000) {
        if (!menu.__xvdCtx || menu.__xvdCtx.at !== lastPhotoContext.at) menu.__xvdCtx = lastPhotoContext;
      }
      if (!menu.__xvdCtx) return;
      const container = insertionContainer(menu);
      if (!container) return;
      const items = nativeItems(menu);
      if (!items.length) return;
      const anchorItem = items.find((it) => PHOTO_CONTEXT_MENU_RE.test(it.textContent || "")) || null;
      const directChildIn = (el) => {
        let cur = el;
        while (cur && cur.parentElement && cur.parentElement !== container) cur = cur.parentElement;
        return cur && cur.parentElement === container ? cur : null;
      };
      const anchorRow = directChildIn(anchorItem) || directChildIn(items[items.length - 1]);
      if (!anchorRow) return;

      // 同一时间全页只会有一个图片右键菜单：整页范围去重并清除旧实例节点，彻底杜绝上下重复。
      const pickOne = (kind) => {
        const all = [...doc.querySelectorAll(`.xvd-ctx-root[data-xvd-kind='${kind}']`)];
        const mine = all.filter((r) => r.__xvdState);
        const keep = mine[0] || null;
        for (const r of all) if (r !== keep) r.remove();
        return keep;
      };
      let copyRoot = pickOne("ctx-copy");
      let dlRoot = pickOne("ctx-download");
      if (!copyRoot) copyRoot = buildContextItem(menu, "copy");
      if (!dlRoot) dlRoot = buildContextItem(menu, "download");

      copyRoot.__xvdState.ctx = menu.__xvdCtx;
      dlRoot.__xvdState.ctx = menu.__xvdCtx;
      const copyText = copyRoot.querySelector(".xvd-menu-text");
      if (copyText) copyText.textContent = t("copyOriginal");
      const dlText = dlRoot.querySelector(".xvd-menu-text");
      if (dlText) dlText.textContent = t("downloadOriginal");

      // 强制锚定在「复制照片链接」正下方，防止 React 重绘时被挤到菜单顶部。
      if (copyRoot.parentElement !== container || anchorRow.nextElementSibling !== copyRoot) {
        anchorRow.after(copyRoot);
      }
      if (dlRoot.parentElement !== container || copyRoot.nextElementSibling !== dlRoot) {
        copyRoot.after(dlRoot);
      }
      // v1.5.1：注入「复制原图」时立刻预取原图并后台转 PNG，点击近乎瞬间完成。
      if (menu.__xvdCtx && menu.__xvdCtx.photo && menu.__xvdCtx.photo.url) prefetchPhoto(menu.__xvdCtx.photo.url, { png: true });
    }

    // ---- v1.4.2：界面语言 ----
    function relabelAll() {
      for (const root of doc.querySelectorAll(".xvd-root")) {
        const kind = root.dataset.xvdKind;
        const text = root.querySelector(".xvd-menu-text");
        if (!text) continue;
        if (kind === "video") text.textContent = t("downloadVideo");
        else if (kind === "copy") text.textContent = t("copyImage");
        else if (kind === "download") text.textContent = t("downloadImage");
        else if (kind === "copytext") text.textContent = t("copyFull");
        else if (kind === "export") text.textContent = t("exportPost");
        else if (kind === "ctx-copy") text.textContent = t("copyOriginal");
        else if (kind === "ctx-download") text.textContent = t("downloadOriginal");
        else if (kind === "subs" || kind === "subs-srt") relabelSubs(root);
        const panel = root.querySelector(".xvd-photo-panel");
        if (panel && (kind === "copy" || kind === "download")) {
          panel.setAttribute("aria-label", kind === "copy" ? t("pickCopy") : t("pickDownload"));
          if (!panel.hidden && root.__xvdState) setPhotoExpanded(root, true);
        }
      }
    }

    function applyUiLang(lang) {
      const next = normalizeUiLang(lang);
      if (next === uiLang) return;
      uiLang = next;
      variantsCache.clear();
      relabelAll();
      for (const root of doc.querySelectorAll(".xvd-root[data-xvd-kind='video']")) {
        const panel = root.querySelector(".xvd-panel");
        if (panel) panel.setAttribute("aria-label", t("pickQuality"));
        if (panel && !panel.hidden && root.__xvdState) setExpanded(root, true);
      }
    }

    function loadUiLang() {
      try {
        if (typeof chrome === "undefined" || !chrome.storage) return;
        const sync = chrome.storage.sync;
        if (sync) {
          Promise.resolve(sync.get({ uiLang: "zh" }))
            .then((saved) => {
              if (saved) applyUiLang(saved.uiLang);
            })
            .catch(() => {});
        }
        if (chrome.storage.onChanged) {
          chrome.storage.onChanged.addListener((changes, areaName) => {
            if (changes.uiLang && (!areaName || areaName === "sync" || areaName === "local")) applyUiLang(changes.uiLang.newValue);
          });
        }
      } catch {
        /* ignore */
      }
    }

    function scan() {
      if (!aliveRuntime()) {
        teardown();
        return;
      }
      let handledPhoto = false;
      let handledShare = false;
      const menus = candidateMenus();
      for (const menu of menus) {
        if (menu.closest(".xvd-root")) continue;
        if (!nativeItems(menu).length) continue;
        if (isPhotoContextMenu(menu)) {
          if (!handledPhoto) {
            ensurePhotoContextItems(menu);
            handledPhoto = true;
          }
          continue;
        }
        if (handledShare) continue;
        if (!isShareMenu(menu, pending)) continue;
        const trigger = resolveTrigger(menu);
        if (!trigger || !trigger.status || !trigger.status.id) continue;
        const st = stateFor(trigger);
        const article = st.article && st.article.isConnected !== false ? st.article : null;

        // 每次扫描都重新看 DOM：视频延迟加载时也能补上。
        const domVideo = article ? articleHasVideo(article) : !!st.hasVideo;
        const domPhotos = article ? photosFromArticle(article, st.status) : [];
        const photoLinks = article ? photoLinksInArticle(article) : false;

        const entry = prefetch(st.status);
        const result = entry.result;
        const remoteVideo = !!(result && result.ok && Array.isArray(result.videos) && result.videos.some((v) => v.options && v.options.length));
        const remotePhotos = result && Array.isArray(result.photos) ? result.photos : [];

        // 只要画面上看到视频／GIF，就立刻显示「下载视频」；否则等公开界面确认有视频。
        st.showVideo = domVideo || remoteVideo || !!st.showVideo;
        st.photos = mergePhotos(domPhotos, remotePhotos, st.status);

        if (!result && (!st.showVideo || photoLinks || !domPhotos.length)) {
          if (!st.waiting) {
            st.waiting = true;
            entry.promise?.then(() => {
              st.waiting = false;
              schedule();
            });
          }
        }
        ensureItems(menu, st);
        handledShare = true;
        warmFullPost(st);
      }
      if (!handledPhoto) {
        for (const stale of doc.querySelectorAll(".xvd-ctx-root")) stale.remove();
      }
      if (!handledShare) {
        for (const stale of doc.querySelectorAll(".xvd-root:not(.xvd-ctx-root)")) stale.remove();
      }
      setMenuOpen(handledPhoto || handledShare);
    }

    // v1.4.5：只有菜单开着时才用定时器补扫（以前是整页每 0.7 秒永久轮询）。
    let menuOpen = false;
    let menuTimer = 0;
    function setMenuOpen(open) {
      menuOpen = open;
      if (!win) return;
      win.clearTimeout(menuTimer);
      if (open) menuTimer = win.setTimeout(() => schedule(), 400);
    }

    function aliveRuntime() {
      if (doc.documentElement && doc.documentElement.dataset && doc.documentElement.dataset.xvdActive && doc.documentElement.dataset.xvdActive !== INSTANCE_ID) {
        return false;
      }
      if (globalThis.__XVD_TEST) return true;
      try {
        return !!(chrome && chrome.runtime && chrome.runtime.id);
      } catch {
        return false;
      }
    }

    let torn = false;
    function teardown() {
      if (torn) return;
      torn = true;
      try {
        observer.disconnect();
      } catch {
        /* ignore */
      }
      if (win) {
        win.clearTimeout(menuTimer);
        win.clearTimeout(timer);
      }
      for (const root of doc.querySelectorAll(".xvd-root")) if (root.__xvdState) root.remove();
      if (globalThis.__XVD_STARTED) globalThis.__XVD_STARTED = null;
    }

    function scheduleRetries() {
      if (!win) return;
      for (const ms of SHARE_RETRY_MS) win.setTimeout(() => schedule(), ms);
    }

    let timer = 0;
    let microQueued = false;

    function runScanSafe() {
      try {
        scan();
      } catch (error) {
        if (globalThis.__XVD_TEST) {
          const list = globalThis.__XVD_ERRORS || (globalThis.__XVD_ERRORS = []);
          list.push(String(error && error.stack ? error.stack : error));
        }
        console.error("X 视频下载：处理分享菜单时发生错误", error);
      } finally {
        // 丢弃本次 scan() 自身 DOM 操作产生的变更记录，从根源杜绝 MutationObserver 自触发死循环。
        try {
          if (observer && typeof observer.takeRecords === "function") observer.takeRecords();
        } catch {
          /* ignore */
        }
      }
    }

    function nodeLooksLikeMenu(node) {
      if (!node || node.nodeType !== 1) return false;
      if (node.classList && (node.classList.contains("xvd-root") || node.classList.contains("xvd-toast"))) return false;
      try {
        if (node.matches && node.matches("[role='menu'], [data-testid='Dropdown'], [data-share-menu], [data-base-ui-portal]")) return true;
        if (node.querySelector && node.querySelector("[role='menu'], [data-testid='Dropdown'], [data-share-menu], [data-base-ui-portal]")) return true;
      } catch {
        /* ignore */
      }
      return false;
    }

    // v1.4.3：菜单节点出现时走 microtask 同帧扫描（0ms）。
    // v1.4.5：其他 DOM 变化（时间轴滚动、视频播放计时等，每秒上百次）只有在菜单开着时才触发扫描。
    // v1.4.10：忽略插件自身节点变更；菜单已打开后的普通属性变化走防抖定时器，彻底杜绝微任务自激循环。
    function schedule(mutations) {
      if (!win || torn) return;
      let urgent = false;
      let relevant = false;
      if (mutations && mutations.length) {
        for (const m of mutations) {
          if (m.target && m.target.closest && m.target.closest(".xvd-root, .xvd-toast, .xvdt-root, .xvd-sub-stage, .xvd-sub-btn")) {
            continue;
          }
          if (m.type === "attributes") {
            if (m.attributeName === "aria-expanded" && m.target.getAttribute && m.target.getAttribute("aria-expanded") === "true") {
              urgent = true;
              relevant = true;
              break;
            }
            if (menuOpen) relevant = true;
            continue;
          }
          for (const n of m.addedNodes || []) {
            if (n && n.nodeType === 1 && n.classList && (n.classList.contains("xvd-root") || n.classList.contains("xvd-toast") || n.classList.contains("xvdt-root"))) continue;
            relevant = true;
            if (nodeLooksLikeMenu(n)) {
              urgent = true;
              break;
            }
          }
          if (urgent) break;
          for (const n of m.removedNodes || []) {
            if (n && n.nodeType === 1 && n.classList && (n.classList.contains("xvd-root") || n.classList.contains("xvd-toast") || n.classList.contains("xvdt-root"))) continue;
            if (menuOpen) relevant = true;
          }
        }
        if (!urgent && (!menuOpen || !relevant)) return;
      }
      if (urgent) {
        if (!microQueued) {
          microQueued = true;
          Promise.resolve().then(() => {
            microQueued = false;
            if (!torn) runScanSafe();
          });
        }
        return;
      }
      win.clearTimeout(timer);
      timer = win.setTimeout(runScanSafe, 30);
    }

    doc.addEventListener("contextmenu", recordPhotoContext, true);
    loadUiLang();

    const observer = new MutationObserver((mutations) => schedule(mutations));
    observer.observe(doc.documentElement || doc, {
      childList: true,
      subtree: true,
      attributes: true,
      // v1.4.5：不再监听整页的 style 变化（视频、动画每帧都会改 style）。
      attributeFilter: ["aria-expanded", "data-open", "hidden"],
    });
    globalThis.__XVD_HELPERS = {
      statusFromArticle,
      postContainerOf,
      parseStatusHref,
      saveBlob,
      toast: (message, isError) => showNativeToast(message, isError),
      uiLang: () => uiLang,
    };
    return { scan };
  }

  function start() {
    const runtime = extensionRuntime();
    if (!runtime || typeof runtime.sendMessage !== "function") return null;
    if (globalThis.__XVD_DOC === document && globalThis.__XVD_STARTED) return globalThis.__XVD_STARTED;
    globalThis.__XVD_DOC = document;
    globalThis.__XVD_STARTED = boot(document, runtime);
    return globalThis.__XVD_STARTED;
  }

  start();
})();
