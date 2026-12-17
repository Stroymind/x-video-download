// 在 x.com / twitter.com 貼文的「分享」選單裡加入「下載影片」，並可選擇清晰度。
// 分享選單是 X 動態產生的，所以會持續觀看頁面變化。不下載時不連網。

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
  // 貼文容器：新版（article）、舊版（article[data-testid='tweet']），以及少數沒有 article 的版面。
  const POST_FALLBACK_SELECTOR = "[data-testid='cellInnerDiv']";
  const SHARE_WINDOW_MS = 4000;
  const SHARE_RETRY_MS = [0, 60, 150, 300, 600, 1000, 1600, 2500, 3500];
  const SVG_NS = "http://www.w3.org/2000/svg";

  // 分享按鈕的 aria-label（多種語言）。只比對開頭，避免誤判其他按鈕。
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

  // 分享選單常見項目文字；「···」更多選單常見項目文字。用來確認打開的是分享選單。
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
      /* 一般網頁沒有 chrome.runtime。 */
    }
    return globalThis.__XVD_TEST || null;
  }

  function isTimeLink(anchor) {
    if ((anchor.id || "").endsWith("-time")) return true;
    if (anchor.querySelector("time")) return true;
    const href = anchor.getAttribute("href") || "";
    // 時間連結只會指向 /user/status/ID 本身，不會是 /photo/、/video/、/analytics。
    const exact = /^\/(?:[A-Za-z0-9_]{1,15}|i(?:\/web)?)\/status(?:es)?\/\d+\/?(?:[?#].*)?$/.test(href.replace(/^https?:\/\/[^/]+/, ""));
    const text0 = (anchor.textContent || "").trim();
    // 時間軸上的相對時間：3s、5m、12h、2d、3w，或「3 小時」「5分钟」。
    if (exact && /^\d+\s*(s|m|h|d|w|秒|分鐘|分钟|分|小時|小时|時|时|天|週|周)$/i.test(text0)) return true;
    if (exact && /^(now|剛剛|刚刚|たった今)$/i.test(text0)) return true;
    const text = (anchor.textContent || "").trim();
    if (!text || text.length > 48) return false;
    return /\d/.test(text) && /[:·年日]|AM|PM|月|小時|分钟|分鐘|now|Nov|Dec|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct/i.test(text);
  }

  // 找出這則貼文自己的編號。時間連結最可靠；引用貼文的連結排在後面，不會被選到。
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
      // 引用貼文／嵌入貼文裡的連結不是這則貼文自己的編號。
      if (inQuoted(anchor, article)) continue;
      const status = parseStatusHref(anchor.getAttribute("href") || "");
      if (status) found.push({ anchor, status });
    }
    const timeLink = found.find((item) => isTimeLink(item.anchor));
    // 單則貼文頁：網址上的編號就是主貼文；若這張卡片的時間連結指向別的編號（例如上層貼文），
    // 只要卡片內有網址上的編號，就以網址為準……除非時間連結本身屬於這張卡片且網址編號不在卡片中。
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
    // 單則貼文頁：主要貼文沒有時間連結時，用網址。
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
      if (VIDEO_LABELS.has(label) || /^(embedded video|video player|影片播放器)/.test(label)) return true;
    }
    for (const anchor of article.querySelectorAll("a[href*='/video/'], a[href*='/gif/'], a[href^='/i/status/']")) {
      if (/\/(video|gif)\/\d+/.test(anchor.getAttribute("href") || "")) return true;
    }
    // 影片播放器外框（新版 role=group aria-label="Video"，舊版 data-testid）。
    if (article.querySelector("[data-testid='previewInterstitial'], [data-testid='playButton'], [aria-label='Video'] [aria-label='Play'], [aria-label='GIF']")) return true;
    // 敏感內容遮罩：媒體被遮住時仍可能是影片，交給公開介面判斷，但先當作可能有影片。
    return false;
  }

  function inQuoted(node, article) {
    const q = node.closest(QUOTED_SELECTOR);
    if (q && q !== article && article.contains(q)) return true;
    const owner = node.closest("article");
    return !!(owner && owner !== article && article.contains(owner));
  }

  // 只看這則貼文自己的影片（不含引用貼文）。
  function ownHasVideo(article) {
    return articleHasVideo(article);
  }

  // 從貼文 DOM 取出圖片（含引用貼文裡的圖片），統一成原圖網址，排除頭像、表情、卡片圖、影片封面。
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
      // X 文章的封面圖不是貼文圖片。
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
    // 連結 /status/<id>/photo/n 但圖片尚未載入時，無法得知網址，交給公開介面補。
    void status;
    // 自己的圖片排前面，引用貼文的圖片排後面。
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
      // X 的「分享」圖示：向上箭頭加托盤。
      if (/M12 2\.59l5\.7 5\.7/.test(d) || (/V16h-2V6\.41/.test(d) && /M21 15/.test(d))) return true;
      // 舊版「上傳托盤」分享圖示（M4 12v...）。
      if (/^M4 12v/.test(d) && /M21 15/.test(d)) return true;
      if (/M12 1\.59/.test(d) && /M21 15/.test(d)) return true;
    }
    return false;
  }

  // 判斷點到的元素是否為貼文操作列上的「分享」按鈕。
  function shareButtonFrom(target) {
    if (!target || !target.closest) return null;
    let button = target.closest("button, [role='button'], [data-engagement-action='share']");
    if (!button) return null;
    // data-engagement-action 可能在按鈕外層的包裝元素上。
    const actionWrap = button.closest("[data-engagement-action]") || (target.closest && target.closest("[data-engagement-action]"));
    const action = actionWrap ? actionWrap.getAttribute("data-engagement-action") : "";
    if (actionWrap && actionWrap !== button && action === "share" && !button.matches("button, [role='button']")) {
      button = actionWrap.querySelector("button, [role='button']") || actionWrap;
    }
    const article = postContainerOf(button);
    if (!article) return null;
    // 新版 X（2026 改版）的分享按鈕：data-engagement-action="share"，沒有 data-testid。
    if (action === "share" || button.getAttribute("data-engagement-action") === "share") return { button, article };
    if (action && action !== "share") return null;
    const earlyLabel = labelOf(button);
    if (button.querySelector("svg use[href*='share']")) return { button, article };
    const testid = button.getAttribute("data-testid") || "";
    if (NON_SHARE_TESTID.has(testid) || button.closest("[data-testid='caret']")) return null;
    const group = button.closest("[role='group']");
    if (!group || !article.contains(group)) {
      // 沒有操作列容器時，只接受明確的分享標籤或分享圖示。
      if ((earlyLabel && SHARE_LABEL_RE.test(earlyLabel) && !NON_SHARE_LABEL_RE.test(earlyLabel)) || looksLikeShareIcon(button)) {
        return { button, article };
      }
      return null;
    }
    // 操作列通常有回覆按鈕；沒有時仍可用分享標籤／圖示判斷。
    const hasReply = group.querySelector(
      "[data-testid='reply'], [data-engagement-action='reply'], [aria-label*='Reply'], [aria-label*='Replies'], [aria-label*='回覆'], [aria-label*='回复'], [aria-label*='返信']"
    );
    if (!hasReply && !(earlyLabel && SHARE_LABEL_RE.test(earlyLabel)) && !looksLikeShareIcon(button)) return null;
    // 按鈕必須屬於這則貼文本身，而不是裡面的引用貼文。
    if (inQuoted(group, article)) return null;
    // 按鈕必須屬於這則貼文本身，而不是裡面的引用貼文。
    const owner = group.closest(POST_SELECTOR);
    if (owner && owner !== article) return null;

    const label = labelOf(button);
    if (label && NON_SHARE_LABEL_RE.test(label)) return null;
    if (label && SHARE_LABEL_RE.test(label)) return { button, article };
    if (looksLikeShareIcon(button)) return { button, article };
    if (label) return null;

    // 沒有文字標籤時：操作列最後一個按鈕通常是分享。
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

  function boot(doc, runtime) {
    const win = doc.defaultView;
    let pending = null; // { article, button, status, hasVideo, at }
    let otherPopup = null; // 最近一次點了「···」等其他選單按鈕
    let variantsCache = new Map();

    const now = () => Date.now();

    function recordTrigger(event) {
      const target = event.target;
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
        if (status && status.id) prefetch(status);
        scheduleRetries();
        return;
      }
      if (target && target.closest && target.closest("[role='menu'], [data-share-menu], .xvd-root")) return;
      // 點了其他會打開選單的按鈕（例如 ···），就不要把接下來的選單當成分享選單。
      const other = target && target.closest ? target.closest("button, [role='button'], a[role='link']") : null;
      if (other && (other.getAttribute("aria-haspopup") || other.getAttribute("data-testid") === "caret")) {
        pending = null;
        otherPopup = { at: now() };
      } else if (other) {
        otherPopup = null;
      }
    }

    doc.addEventListener("pointerdown", recordTrigger, true);
    doc.addEventListener("click", (event) => {
      // 鍵盤觸發（Enter/Space）只會有 click。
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
      if (hit && (hit.promise || now() - hit.at < 4 * 60 * 1000)) return hit;
      const entry = { at: now(), promise: null, result: null };
      entry.promise = Promise.resolve()
        .then(() => runtime.sendMessage({ type: "xvd-variants", tweetId: status.id, screenName: status.screenName }))
        .then((result) => {
          entry.result = result || { ok: false, message: "擴充功能沒有回應，請重新整理頁面後再試" };
          entry.promise = null;
          entry.at = now();
          // 失敗結果也保留一段時間，避免選單開著時每 0.7 秒重覆請求。
          return entry.result;
        })
        .catch(() => {
          entry.promise = null;
          entry.result = { ok: false, message: "擴充功能沒有回應，請重新整理頁面後再試" };
          return entry.result;
        });
      variantsCache.set(key, entry);
      return entry;
    }

    function menuRoot(menu) {
      return menu.closest("[data-testid='Dropdown']") || menu;
    }

    // 新版 X 的分享選單有 data-share-menu，並以 aria-labelledby 指向打開它的分享按鈕。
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
      // 語言不在清單內時，只要剛剛點的是分享按鈕，而且選單裡有項目，就視為分享選單。
      return !!(trigger && menu.querySelector("[role='menuitem']"));
    }

    function nativeItems(menu) {
      return [...menu.querySelectorAll("[role='menuitem']")].filter((item) => !item.closest(".xvd-root"));
    }

    // 複製 X 原生選單項目的樣式，讓「下載影片」看起來像內建功能。
    function adoptNativeStyles(item, sample) {
      if (!sample || !win) return;
      const cs = win.getComputedStyle(sample);
      const copy = ["color", "fontFamily", "fontSize", "fontWeight", "lineHeight", "paddingTop", "paddingBottom", "paddingLeft", "paddingRight", "backgroundColor"];
      for (const prop of copy) {
        const value = cs[prop];
        if (value) item.style[prop] = value;
      }
      item.style.backgroundColor = "transparent";
      const sampleIcon = sample.querySelector("svg");
      const icon = item.querySelector(".xvd-menu-icon");
      if (sampleIcon && icon) {
        const ics = win.getComputedStyle(sampleIcon);
        if (ics.color) icon.style.color = ics.color;
        const holder = sampleIcon.parentElement;
        if (holder && holder !== sample) {
          const hcs = win.getComputedStyle(holder);
          const gap = hcs.marginInlineEnd || hcs.marginRight;
          const iconWrap = item.querySelector(".xvd-menu-icon-wrap");
          if (gap && parseFloat(gap) > 0 && iconWrap) iconWrap.style.marginInlineEnd = gap;
        }
      }
      // 文字顏色以原生項目裡的文字為準。
      const textNode = [...sample.querySelectorAll("span, div")].find((node) => (node.textContent || "").trim());
      if (textNode) {
        const tcs = win.getComputedStyle(textNode);
        if (tcs.color) item.style.color = tcs.color;
      }
    }

    function markTheme(root, sample) {
      if (!win) return;
      let node = sample || root.parentElement;
      let dark = null;
      while (node && dark === null) {
        const bg = win.getComputedStyle(node).backgroundColor || "";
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
        const color = win.getComputedStyle(root).color || "";
        const m = color.match(/rgba?\(([^)]+)\)/);
        if (m) {
          const parts = m[1].split(",").map((v) => parseFloat(v));
          dark = (0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2]) / 255 > 0.5;
        }
      }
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

    function closeMenu() {
      const init = { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true, cancelable: true };
      (doc.activeElement || doc.body).dispatchEvent(new KeyboardEvent("keydown", init));
      doc.dispatchEvent(new KeyboardEvent("keydown", init));
    }

    // 複製圖片、圖片下載圖示（24x24，顯示為 18.75px）。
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
      text.textContent = mode === "copy" ? "複製圖片" : "下載圖片";

      const chevronWrap = doc.createElement("div");
      chevronWrap.className = "xvd-menu-chevron-wrap";
      chevronWrap.appendChild(svgIcon(doc, CHEVRON_ICON, "xvd-menu-chevron"));
      chevronWrap.hidden = true;

      item.append(iconWrap, text, chevronWrap);

      const panel = doc.createElement("div");
      panel.className = "xvd-panel xvd-photo-panel";
      panel.setAttribute("role", "group");
      panel.setAttribute("aria-label", mode === "copy" ? "選擇要複製的圖片" : "選擇要下載的圖片");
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

      const activate = (event) => {
        stop(event);
        const photos = trigger.photos || [];
        if (photos.length > 1) {
          setPhotoExpanded(root, !state.expanded);
          return;
        }
        if (!photos.length) return;
        if (mode === "copy") void copyPhoto(root, photos[0]);
        else void downloadPhotos(root, [photos[0]]);
      };
      item.addEventListener("click", activate, true);
      item.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") activate(event);
        else if (event.key === "ArrowRight" && !state.expanded && (trigger.photos || []).length > 1) {
          stop(event);
          setPhotoExpanded(root, true);
        } else if (event.key === "ArrowLeft" && state.expanded) {
          stop(event);
          setPhotoExpanded(root, false);
        }
      }, true);
      return root;
    }

    function refreshPhotoItem(root) {
      const state = root.__xvdState;
      const photos = state.trigger.photos || [];
      const chevron = root.querySelector(".xvd-menu-chevron-wrap");
      const item = root.querySelector(".xvd-menu-item");
      const multi = photos.length > 1;
      if (chevron) chevron.hidden = !multi;
      if (multi) {
        item.setAttribute("aria-haspopup", "true");
        item.setAttribute("aria-expanded", state.expanded ? "true" : "false");
      } else {
        item.removeAttribute("aria-haspopup");
        item.removeAttribute("aria-expanded");
      }
    }

    function photoStatus(root, message, isError) {
      const status = root.querySelector(".xvd-photo-status");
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
      const comma = dataUrl.indexOf(",");
      const mime = (dataUrl.slice(5, comma).split(";")[0] || "image/jpeg").toLowerCase();
      const binary = atob(dataUrl.slice(comma + 1));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const blob = new Blob([bytes], { type: mime });
      if (blob.type === "image/png") return blob;
      const bitmap = await createImageBitmap(blob);
      const canvas = doc.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext("2d").drawImage(bitmap, 0, 0);
      if (bitmap.close) bitmap.close();
      return await new Promise((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("png"))), "image/png")
      );
    }

    async function copyPhoto(root, photo) {
      const state = root.__xvdState;
      if (state.busy) return;
      state.busy = true;
      try {
        if (!navigator.clipboard || typeof navigator.clipboard.write !== "function" || typeof ClipboardItem === "undefined") {
          throw new Error("clipboard");
        }
        // 先在點擊事件內呼叫 clipboard.write，並把 PNG 以 Promise 傳入，避免等待網路後失去使用者操作授權。
        const pngPromise = Promise.resolve()
          .then(() => runtime.sendMessage({ type: "xvd-fetch-photo", url: photo.url }))
          .then((res) => {
            if (!res || !res.ok || !res.dataUrl) throw new Error((res && res.message) || "fetch");
            return dataUrlToPngBlob(res.dataUrl);
          });
        await navigator.clipboard.write([new ClipboardItem({ "image/png": pngPromise })]);
        if (!root.isConnected) return;
        photoStatus(root, "已複製原圖", false);
        closeLater(root, 800);
      } catch (error) {
        let message = "無法複製圖片，請改用「下載圖片」";
        try {
          const r = await Promise.resolve().then(() => runtime.sendMessage({ type: "xvd-fetch-photo", url: photo.url }));
          if (r && !r.ok && r.message) message = r.message;
        } catch {
          /* 保留預設訊息 */
        }
        if (root.isConnected) photoStatus(root, message, true);
      } finally {
        state.busy = false;
      }
    }

    async function downloadPhotos(root, photos) {
      const state = root.__xvdState;
      if (state.busy) return;
      state.busy = true;
      const status = state.trigger.status || {};
      let response;
      try {
        response = await runtime.sendMessage({
          type: "xvd-download-photo",
          tweetId: status.id,
          screenName: status.screenName,
          photos: photos.map((p) => ({ url: p.url, filename: p.filename, index: p.index })),
        });
      } catch {
        response = { ok: false, message: "擴充功能沒有回應，請重新整理頁面後再試" };
      }
      state.busy = false;
      if (!root.isConnected) return;
      if (response && response.ok) {
        photoStatus(root, photos.length > 1 ? `已開始下載 ${photos.length} 張原圖` : "已開始下載原圖", false);
        closeLater(root, 800);
      } else {
        photoStatus(root, (response && response.message) || "瀏覽器無法開始下載", true);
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
        addRow(`下載全部（${photos.length} 張）`, "原圖", null, () => void downloadPhotos(root, photos), true);
      }
      photos.forEach((photo, i) => {
        const meta = [photo.quoted ? "引用貼文" : "", photo.width && photo.height ? `${photo.width}×${photo.height}` : ""]
          .filter(Boolean)
          .join(" · ");
        const thumb = photo.key ? `https://pbs.twimg.com/media/${photo.key}?format=${photo.format || "jpg"}&name=thumb` : null;
        addRow(`圖片 ${i + 1}`, meta, thumb, () => {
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
      text.textContent = "下載影片";

      const chevronWrap = doc.createElement("div");
      chevronWrap.className = "xvd-menu-chevron-wrap";
      chevronWrap.appendChild(svgIcon(doc, CHEVRON_ICON, "xvd-menu-chevron"));

      item.append(iconWrap, text, chevronWrap);

      const panel = doc.createElement("div");
      panel.className = "xvd-panel";
      panel.setAttribute("role", "group");
      panel.setAttribute("aria-label", "選擇清晰度");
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
        showMessage(panel, (result && result.message) || "讀不到這則貼文的影片，請稍後再試", true);
        return;
      }
      const videos = Array.isArray(result.videos) ? result.videos.filter((video) => video.options && video.options.length) : [];
      if (!videos.length) {
        showMessage(panel, "這則貼文沒有可下載的公開影片", true);
        return;
      }
      const doc = panel.ownerDocument;
      panel.textContent = "";
      const showTitles = videos.length > 1;
      for (const video of videos) {
        if (showTitles) {
          const title = doc.createElement("div");
          title.className = "xvd-group-title";
          title.textContent = video.title || "影片";
          panel.appendChild(title);
        }
        video.options.forEach((option, index) => {
          const row = doc.createElement("div");
          row.className = "xvd-option";
          row.setAttribute("role", "menuitem");
          row.setAttribute("tabindex", "0");

          const left = doc.createElement("span");
          left.className = "xvd-option-quality";
          left.textContent = option.label || option.quality || "MP4";

          const right = doc.createElement("span");
          right.className = "xvd-option-meta";
          const meta = [];
          if (option.resolution) meta.push(option.resolution);
          if (option.bitrateText) meta.push(option.bitrateText);
          right.textContent = meta.join(" · ");

          row.append(left, right);
          if (index === 0 && video.options.length > 1) {
            const tag = doc.createElement("span");
            tag.className = "xvd-option-tag";
            tag.textContent = "最高";
            row.appendChild(tag);
          }
          row.title = option.filename || "";

          const choose = async (event) => {
            stop(event);
            if (state.busy) return;
            state.busy = true;
            row.classList.add("xvd-option-busy");
            let response;
            try {
              response = await runtime.sendMessage({
                type: "xvd-download-variant",
                tweetId: state.trigger.status.id,
                screenName: state.trigger.status.screenName,
                url: option.url,
              });
            } catch {
              response = { ok: false, message: "擴充功能沒有回應，請重新整理頁面後再試" };
            }
            state.busy = false;
            row.classList.remove("xvd-option-busy");
            if (!root.isConnected) return;
            if (response && response.ok) {
              showMessage(panel, `已開始下載${response.quality ? `（${response.quality}）` : ""}`, false);
              win.setTimeout(() => {
                if (root.isConnected) closeMenu();
              }, 900);
            } else {
              showMessage(panel, (response && response.message) || "瀏覽器無法開始下載", true);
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
        showMessage(panel, "找不到這則貼文的編號", true);
        return;
      }
      const entry = prefetch(status);
      if (entry.result) {
        renderVariants(root, entry.result);
        return;
      }
      showMessage(panel, "正在讀取清晰度…", false);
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
      return [...menus].filter((menu) => menu.isConnected !== false && isVisible(menu));
    }

    function isVisible(el) {
      if (el.hidden) return false;
      if (el.getAttribute("aria-hidden") === "true") return false;
      if (win && typeof win.getComputedStyle === "function") {
        const cs = win.getComputedStyle(el);
        if (cs && (cs.display === "none" || cs.visibility === "hidden")) return false;
      }
      return true;
    }

    // 把「下載影片」放進原生項目所在的清單容器（新版 X 的選單項目外面包了一層捲動容器）。
    function insertionContainer(menu) {
      const items = nativeItems(menu);
      if (!items.length) return menu.querySelector("[role='menu']") || menu;
      let node = items[items.length - 1].parentElement;
      const menuBox = menuRoot(menu);
      while (node && node !== menu && node !== menuBox) {
        const parent = node.parentElement;
        if (!parent) break;
        // 往上找到「直接包含多個項目」或就是選單本身的容器。
        const siblings = [...parent.children].filter((c) => c.matches("[role='menuitem']") || c.querySelector("[role='menuitem']"));
        if (siblings.length >= 2 || parent === menu || parent.getAttribute("role") === "menu") return parent;
        node = parent;
      }
      return node && (node === menu || node === menuBox) ? node : menu.querySelector("[role='menu']") || menu;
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

    // 不依賴點擊紀錄，直接從選單本身推回是哪一則貼文。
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

    // 把同一則貼文的觸發資料合併保存，避免每次掃描都重新判斷。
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

    // ---- v1.4.0：複製全文 / 匯出推文 ----

    const TEXT_ICON =
      "M14 2H6C4.9 2 4 2.9 4 4v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8l-6-6zm4 18H6V4h7v5h5v11zM8 12h8v2H8v-2zm0 4h8v2H8v-2zm0-8h3v2H8V8z";
    const EXPORT_ICON =
      "M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm0 12H4V8h16v10zm-8-1l4-4h-2.5v-3h-3v3H8l4 4z";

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

    // 時間軸上收合的長推文、或只有預覽卡的 X 文章：讀取該貼文頁（同源、公開頁面）取得完整內容。
    async function resolveFullPost(st) {
      const api = postApi();
      const article = st.article && st.article.isConnected !== false ? st.article : null;
      const status = st.status;
      let post = article ? api.extractPost(article, status) : null;
      const needsFull = !post || post.truncated || post.partialArticle || (post.kind !== "article" && !post.blocks.length);
      if (!needsFull || !status || !status.id) return post;
      try {
        const handle = status.screenName && status.screenName !== "i" ? status.screenName : "i";
        const response = await fetch("https://x.com/" + handle + "/status/" + status.id, {
          credentials: "same-origin",
          headers: { accept: "text/html" },
        });
        if (!response.ok) return post;
        const html = await response.text();
        const remoteDoc = new DOMParser().parseFromString(html, "text/html");
        const remoteArticle = api.findPostInDocument(remoteDoc, status.id);
        if (!remoteArticle) return post;
        const remote = api.extractPost(remoteArticle, status);
        if (!remote) return post;
        const remoteBetter =
          !post ||
          (post.partialArticle && remote.kind === "article" && !remote.partialArticle) ||
          (post.truncated && !remote.truncated) ||
          plainLength(remote) > plainLength(post) + 20;
        if (remoteBetter) {
          // 保留目前頁面上較完整的作者資訊。
          if (post) {
            remote.author.name = remote.author.name || post.author.name;
            remote.author.handle = remote.author.handle || post.author.handle;
            if (!remote.date && post.date) remote.date = post.date;
          }
          remote.source = "status-page";
          return remote;
        }
      } catch {
        /* 讀不到貼文頁時，使用目前頁面上的內容。 */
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
      text.textContent = kind === "copytext" ? "複製全文" : "匯出推文";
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
      const area = doc.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      doc.body.appendChild(area);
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
      try {
        if (!api) throw new Error("module");
        actionStatus(root, "正在整理全文…", false);
        // 先在點擊事件內開始寫入剪貼簿，內容以 Promise 傳入，避免等待網路後失去使用者操作授權。
        const postPromise = resolveFullPost(state.trigger);
        let post = null;
        let written = false;
        const clip = win.navigator.clipboard;
        const ClipItem = win.ClipboardItem;
        if (clip && typeof clip.write === "function" && typeof ClipItem === "function") {
          try {
            const htmlPromise = postPromise.then((p) => {
              if (!p) throw new Error("post");
              return new Blob([api.renderHtml(p)], { type: "text/html" });
            });
            const textPromise = postPromise.then((p) => {
              if (!p) throw new Error("post");
              return new Blob([api.renderMarkdown(p)], { type: "text/plain" });
            });
            htmlPromise.catch(() => {});
            textPromise.catch(() => {});
            await clip.write([new ClipItem({ "text/html": htmlPromise, "text/plain": textPromise })]);
            written = true;
          } catch {
            written = false;
          }
        }
        post = await postPromise;
        if (!post) throw new Error("post");
        const markdown = api.renderMarkdown(post);
        if (!written) {
          if (clip && typeof clip.writeText === "function") {
            try {
              await clip.writeText(markdown);
              written = true;
            } catch {
              written = false;
            }
          }
          if (!written) written = legacyCopy(markdown);
        }
        if (!written) throw new Error("clipboard");
        if (!root.isConnected) return;
        let message = "已複製全文";
        if (post.truncated) message = "已複製全文（長推文仍為收合狀態，只含顯示的部分）";
        else if (post.partialArticle) message = "已複製文章預覽（沒有完整內文）";
        actionStatus(root, message, false);
        closeLater(root, 1200);
      } catch (error) {
        if (root.isConnected) actionStatus(root, error && error.message === "post" ? "讀不到這則貼文的內容" : "無法寫入剪貼簿，請再試一次", true);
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
      const comma = dataUrl.indexOf(",");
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
      const url = URL.createObjectURL(blob);
      const a = doc.createElement("a");
      a.href = url;
      a.download = filename;
      a.style.display = "none";
      doc.body.appendChild(a);
      a.click();
      a.remove();
      win.setTimeout(() => URL.revokeObjectURL(url), 60000);
    }

    async function exportPost(root) {
      const state = root.__xvdState;
      if (state.busy) return;
      state.busy = true;
      const api = postApi();
      try {
        if (!api) throw new Error("module");
        actionStatus(root, "正在整理內容…", false);
        const post = await resolveFullPost(state.trigger);
        if (!post) throw new Error("post");
        const base = baseName(post, state.trigger.status);
        const images = post.images || [];
        if (!images.length) {
          const md = api.renderMarkdown(post, { frontmatter: true });
          saveBlob(new Blob([md], { type: "text/markdown;charset=utf-8" }), base + ".md");
          if (root.isConnected) {
            actionStatus(root, post.truncated || post.partialArticle ? "已匯出 Markdown（內容不完整）" : "已匯出 Markdown", false);
            closeLater(root, 1200);
          }
          return;
        }
        const zip = zipApi();
        if (!zip) throw new Error("module");
        const entries = [];
        const imageMap = new Map();
        const failed = [];
        let n = 0;
        for (const img of images) {
          n += 1;
          if (root.isConnected) actionStatus(root, "正在下載原圖 " + n + "/" + images.length + "…", false);
          let res = null;
          try {
            res = await runtime.sendMessage({ type: "xvd-fetch-photo", url: img.url });
          } catch {
            res = null;
          }
          if (!res || !res.ok || !res.dataUrl) {
            failed.push(img);
            continue;
          }
          const { bytes, mime } = dataUrlToBytes(res.dataUrl);
          const ext = extFromMime(mime, img.ext);
          const name = "images/" + String(n).padStart(2, "0") + "." + ext;
          entries.push({ name, data: bytes });
          imageMap.set(img.key, "./" + name);
        }
        const md = api.renderMarkdown(post, { frontmatter: true, imageMap });
        entries.unshift({ name: base + ".md", data: md });
        const bytes = zip.createZip(entries);
        saveBlob(new Blob([bytes], { type: "application/zip" }), base + ".zip");
        if (root.isConnected) {
          const count = entries.length - 1;
          let message = "已匯出（含 " + count + " 張圖）";
          if (failed.length) message = "已匯出（含 " + count + " 張圖，" + failed.length + " 張讀取失敗，保留原網址）";
          actionStatus(root, message, failed.length > 0 && count === 0);
          closeLater(root, 1400);
        }
      } catch (error) {
        if (root.isConnected) actionStatus(root, error && error.message === "post" ? "讀不到這則貼文的內容" : "匯出失敗，請再試一次", true);
      } finally {
        state.busy = false;
      }
    }

    function ensureItems(menu, st) {
      const container = insertionContainer(menu);
      const existing = (kind) => menu.querySelector(`.xvd-root[data-xvd-kind='${kind}']`);
      // 順序：下載影片 → 複製圖片 → 下載圖片
      if (st.showVideo && !existing("video")) {
        const root = buildItem(doc, menu, st);
        container.appendChild(root);
      }
      if (st.photos && st.photos.length) {
        if (!existing("copy")) {
          const anchor = existing("video");
          const root = buildPhotoItem(doc, menu, st, "copy");
          if (anchor) anchor.after(root);
          else container.appendChild(root);
        }
        if (!existing("download")) {
          const anchor = existing("copy") || existing("video");
          const root = buildPhotoItem(doc, menu, st, "download");
          if (anchor) anchor.after(root);
          else container.appendChild(root);
        }
        for (const root of menu.querySelectorAll(".xvd-photo-root")) {
          root.__xvdState.trigger = st;
          refreshPhotoItem(root);
        }
      }
      // 複製全文、匯出推文：每一則貼文都顯示，排在影片／圖片項目之後。
      for (const kind of ["copytext", "export"]) {
        if (!existing(kind)) {
          const root = buildActionItem(menu, st, kind);
          const prev = kind === "copytext" ? existing("download") || existing("copy") || existing("video") : existing("copytext") || existing("download") || existing("copy") || existing("video");
          if (prev) prev.after(root);
          else container.appendChild(root);
        }
      }
      for (const root of menu.querySelectorAll(".xvd-action-root")) root.__xvdState.trigger = st;
      // 若影片或圖片項目較晚才出現，仍維持：下載影片 → 複製圖片 → 下載圖片 → 複製全文 → 匯出推文。
      const order = ["video", "copy", "download", "copytext", "export"].map(existing).filter(Boolean);
      for (let i = 1; i < order.length; i++) {
        if (order[i - 1].compareDocumentPosition(order[i]) & 2) order[i - 1].after(order[i]);
      }
      // 影片項目若較晚才確認，仍排在圖片項目前面。
      const video = existing("video");
      const firstPhoto = existing("copy") || existing("download");
      if (video && firstPhoto && (video.compareDocumentPosition(firstPhoto) & 2)) firstPhoto.before(video);
    }

    function scan() {
      for (const menu of candidateMenus()) {
        if (menu.closest(".xvd-root")) continue;
        if (!menu.querySelector("[role='menuitem']") && !menu.querySelector("[role='menu']")) continue;
        if (!isShareMenu(menu, pending)) continue;
        const trigger = resolveTrigger(menu);
        if (!trigger || !trigger.status || !trigger.status.id) continue;
        const st = stateFor(trigger);
        const article = st.article && st.article.isConnected !== false ? st.article : null;

        // 每次掃描都重新看 DOM：影片延遲載入時也能補上。
        const domVideo = article ? articleHasVideo(article) : !!st.hasVideo;
        const domPhotos = article ? photosFromArticle(article, st.status) : [];
        const photoLinks = article ? photoLinksInArticle(article) : false;

        const entry = prefetch(st.status);
        const result = entry.result;
        const remoteVideo = !!(result && result.ok && Array.isArray(result.videos) && result.videos.some((v) => v.options && v.options.length));
        const remotePhotos = result && Array.isArray(result.photos) ? result.photos : [];

        // 只要畫面上看到影片／GIF，就立刻顯示「下載影片」；否則等公開介面確認有影片。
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
      }
    }

    function scheduleRetries() {
      if (!win) return;
      for (const ms of SHARE_RETRY_MS) win.setTimeout(schedule, ms);
    }

    let timer = 0;
    function schedule() {
      if (!win) return;
      win.clearTimeout(timer);
      timer = win.setTimeout(() => {
        try {
          scan();
        } catch (error) {
          if (globalThis.__XVD_TEST) {
            const list = globalThis.__XVD_ERRORS || (globalThis.__XVD_ERRORS = []);
            list.push(String(error && error.stack ? error.stack : error));
          }
          console.error("X 影片下載：處理分享選單時發生錯誤", error);
        }
      }, 30);
    }

    const observer = new MutationObserver(schedule);
    observer.observe(doc.documentElement || doc, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-expanded", "data-open", "style", "hidden", "aria-hidden"],
    });
    // 後備：萬一選單是用屬性切換顯示、或事件順序特殊，也定期檢查一次已打開的分享選單。
    if (win) win.setInterval(schedule, 700);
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
