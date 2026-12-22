// 从 X 推文 DOM（一般推文、长推文 Note Tweet、X Article 长文章）提取内容，
// 转成 Markdown（纯文字）与干净的语义 HTML（富文本），供「复制全文」与「导出推文」使用。
// 以传统 script 加载，挂在 globalThis.XVDPost；Node 测试可用 require 读取。

(function (global) {
  "use strict";

  const QUOTED_SELECTOR =
    "[data-slot='embedded-tweet-frame'], [data-testid='quoteTweet'], .embedded-tweet, [data-testid='card.wrapper'] [role='link'] article";
  const TEXT_SELECTOR =
    "[data-testid='tweetText'], [id$='-text'], div[dir='auto'][class*='whitespace-pre-wrap'], div[dir='auto'][class*='whitespace-pre-line']";
  const ARTICLE_BODY_SELECTOR =
    "[data-article-body-html], [data-testid='twitterArticleRichTextView'], [data-testid='longformRichTextComponent'], .x-article-body, .public-DraftEditor-content";
  const ARTICLE_TITLE_SELECTOR = "[data-testid='twitter-article-title']";
  const ARTICLE_COVER_SELECTOR =
    "[aria-label='Article cover image'], [data-testid='article-cover-image'], [data-testid='articleCoverImage']";
  const ARTICLE_CARD_SELECTOR = "[class*='article-card'], [class*='group/article-card']";
  const UI_SELECTOR =
    ".xvd-root, .xvdt-root, .xvd-tr-box, [data-xvd], button, [role='button'], svg, [role='group'][aria-label], [data-engagement-action], [hidden], script, style, noscript, template";
  const SHOW_MORE_RE =
    /^(show more|顯示更多|显示更多|顯示更多內容|展开|展開|もっと見る|더 보기|ver más|voir plus|mehr anzeigen|mostrar mais)$/i;
  const STATUS_RE = /\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d+)/;

  function $(root, sel) {
    try {
      return root && root.querySelector ? root.querySelector(sel) : null;
    } catch {
      return null;
    }
  }

  function $$(root, sel) {
    try {
      return root && root.querySelectorAll ? [...root.querySelectorAll(sel)] : [];
    } catch {
      return [];
    }
  }

  function isEl(node) {
    return !!node && node.nodeType === 1;
  }

  function tagOf(node) {
    return isEl(node) ? String(node.localName || node.tagName || "").toLowerCase() : "";
  }

  function matches(node, sel) {
    try {
      return isEl(node) && node.matches(sel);
    } catch {
      return false;
    }
  }

  function closest(node, sel) {
    try {
      return node && node.closest ? node.closest(sel) : null;
    } catch {
      return null;
    }
  }

  function inQuoted(node, article) {
    const q = closest(node, QUOTED_SELECTOR);
    if (q && q !== article && (!article || article.contains(q))) return true;
    const owner = closest(node, "article");
    return !!(owner && article && owner !== article && article.contains(owner));
  }

  function isUi(node) {
    return matches(node, UI_SELECTOR);
  }

  function cleanText(s) {
    return String(s || "").replace(/\u00a0/g, " ");
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function escapeMdText(s) {
    // v1.4.5：不再给词内/账号名里的下划线（如 @foo_bar、snake_case）乱加反斜杠，仅转义会触发语法冲突的符号。
    return String(s)
      .replace(/([\\`*\[\]])/g, "\\$1")
      .replace(/(^|[^\p{L}\p{N}])_(?=[^\s])/gu, "$1\\_")
      .replace(/(?<=[^\s])_(?=[^\p{L}\p{N}]|$)/gu, "\\_")
      .replace(/~~/g, "\\~\\~");
  }

  function escapeMdUrl(url) {
    return String(url).replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/ /g, "%20");
  }

  // ---------- 图片网址 ----------

  // 只接受 https://pbs.twimg.com/media/... 的图片，统一成原图（name=orig）。
  function normalizeImage(raw) {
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
    if (!["jpg", "png", "webp", "gif"].includes(format)) return null;
    return { key: m[1], format, ext: format, url: "https://pbs.twimg.com/media/" + m[1] + "?format=" + format + "&name=orig" };
  }

  function imageFromImg(img) {
    const direct = normalizeImage(img.getAttribute("src") || "");
    if (direct) return direct;
    for (const part of String(img.getAttribute("srcset") || "").split(",")) {
      const n = normalizeImage(part.trim().split(/\s+/)[0]);
      if (n) return n;
    }
    return null;
  }

  // ---------- 行内内容 ----------
  // 行内节点：{t:'text',v} {t:'br'} {t:'strong'|'em'|'del'|'code', c:[...]} {t:'link', href, c:[...]} {t:'img', img}

  function absoluteUrl(href, base) {
    if (!href) return "";
    try {
      return new URL(href, base || "https://x.com").href;
    } catch {
      return href;
    }
  }

  function linkTarget(a, base) {
    const href = a.getAttribute("href") || "";
    const title = (a.getAttribute("title") || "").trim();
    if (/^https?:\/\/t\.co\//.test(href) && /^https?:\/\//i.test(title)) return title;
    if (/…$/.test((a.textContent || "").trim()) && /^https?:\/\//i.test(title)) return title;
    return absoluteUrl(href, base);
  }

  function isMediaLink(a) {
    const text = (a.textContent || "").trim();
    return /^pic\.(x|twitter)\.com\//i.test(text);
  }

  function inlineChildren(node, ctx) {
    const out = [];
    for (const child of node.childNodes) out.push(...inlineNode(child, ctx));
    return out;
  }

  function wrapOnce(t, c) {
    if (c.length === 1 && c[0].t === t) return c;
    return [{ t, c }];
  }

  function inlineNode(node, ctx) {
    if (node.nodeType === 3) {
      const v = cleanText(node.nodeValue);
      return v ? [{ t: "text", v }] : [];
    }
    if (!isEl(node)) return [];
    const tag = tagOf(node);
    if (tag === "br") return [{ t: "br" }];
    if (tag === "img") {
      const alt = node.getAttribute("alt") || "";
      const src = node.getAttribute("src") || "";
      if (/emoji/i.test(src)) return alt ? [{ t: "text", v: alt }] : [];
      const img = imageFromImg(node);
      if (img) return [{ t: "img", img, alt }];
      return alt && !/^image$/i.test(alt) ? [{ t: "text", v: alt }] : [];
    }
    if (isUi(node)) return [];
    if (tag === "a") {
      if (isMediaLink(node)) return [];
      const href = linkTarget(node, ctx.base);
      const c = inlineChildren(node, ctx);
      if (!c.length) return [];
      if (!href || /^(javascript|data|vbscript):/i.test(href)) return c;
      return [{ t: "link", href, c }];
    }
    const c = inlineChildren(node, ctx);
    if (!c.length) return [];
    if (tag === "b" || tag === "strong") return wrapOnce("strong", c);
    if (tag === "i" || tag === "em") return wrapOnce("em", c);
    if (tag === "s" || tag === "del" || tag === "strike") return wrapOnce("del", c);
    if (tag === "code") return [{ t: "code", c }];
    // v1.4.5：X 富文本与 Draft.js 常用 inline style / class 标记加粗、斜体、删除线。
    if (tag === "span") {
      const style = node.getAttribute("style") || "";
      const cls = node.getAttribute("class") || "";
      let out = c;
      if (/\btext-decoration\s*:\s*[^;]*line-through/i.test(style) || /\bline-through\b/.test(cls)) out = wrapOnce("del", out);
      if (/\bfont-style\s*:\s*italic\b/i.test(style) || /\bitalic\b/.test(cls)) out = wrapOnce("em", out);
      if (/\bfont-weight\s*:\s*(bold|[6-9]00)\b/i.test(style) || /\bfont-(?:bold|extrabold)\b/.test(cls)) out = wrapOnce("strong", out);
      return out;
    }
    // font（Chrome 整页翻译）、u、mark 等：保留内容即可。
    return c;
  }

  function inlineText(nodes) {
    let s = "";
    for (const n of nodes || []) {
      if (n.t === "text") s += n.v;
      else if (n.t === "br") s += "\n";
      else if (n.c) s += inlineText(n.c);
      else if (n.t === "img") s += n.alt || "";
    }
    return s;
  }

  function trimInlines(nodes) {
    const out = (nodes || []).slice();
    while (out.length && ((out[0].t === "text" && !out[0].v.trim()) || out[0].t === "br")) out.shift();
    while (out.length && ((out[out.length - 1].t === "text" && !out[out.length - 1].v.trim()) || out[out.length - 1].t === "br")) out.pop();
    if (out.length && out[0].t === "text") out[0] = { ...out[0], v: out[0].v.replace(/^\s+/, "") };
    if (out.length && out[out.length - 1].t === "text") out[out.length - 1] = { ...out[out.length - 1], v: out[out.length - 1].v.replace(/\s+$/, "") };
    return out.filter((n) => !(n.t === "text" && n.v === ""));
  }

  // ---------- 区块 ----------

  const BLOCK_TAGS = new Set(["p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "pre", "hr", "figure", "section", "article", "table", "header", "footer", "main", "aside"]);
  const STRUCTURAL_BLOCK_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "pre", "hr", "figure", "table"]);
  const DRAFT_TEXT_BLOCK_RE = /\b(public-DraftStyleDefault-block|longform-unstyled)\b/;

  function isInlineBox(node) {
    if (!isEl(node) || tagOf(node) !== "div") return false;
    const style = node.getAttribute("style") || "";
    if (/\bdisplay\s*:\s*(inline|inline-block|inline-flex|contents)\b/i.test(style)) return true;
    const win = node.ownerDocument && node.ownerDocument.defaultView;
    if (win && typeof win.getComputedStyle === "function") {
      try {
        const disp = win.getComputedStyle(node).display;
        if (disp && (/^inline/i.test(disp) || disp === "contents")) return true;
      } catch {
        /* ignore */
      }
    }
    return false;
  }

  function hasStructuralBlock(node) {
    for (const child of node.children || []) {
      if (isUi(child)) continue;
      const tag = tagOf(child);
      if (STRUCTURAL_BLOCK_TAGS.has(tag)) return true;
      if (tag === "img" && imageFromImg(child)) return true;
      if (hasStructuralBlock(child)) return true;
    }
    return false;
  }

  function isAtomicTextBlock(node) {
    if (!isEl(node)) return false;
    const tag = tagOf(node);
    if (tag === "p") return !hasStructuralBlock(node);
    if (tag === "div") {
      const cls = node.getAttribute("class") || "";
      if (DRAFT_TEXT_BLOCK_RE.test(cls) && !hasStructuralBlock(node)) return true;
      if (
        node.getAttribute("data-block") === "true" &&
        !/\blongform-(atomic|code|blockquote|header|ordered|unordered)/.test(cls) &&
        !hasStructuralBlock(node) &&
        !$(node, "[data-block='true'], p")
      ) {
        return true;
      }
    }
    return false;
  }

  function hasBlockChild(node) {
    for (const child of node.children || []) {
      if (isUi(child)) continue;
      const tag = tagOf(child);
      if (tag === "a") continue;
      if (BLOCK_TAGS.has(tag) && !isInlineBox(child)) return true;
      if (hasBlockChild(child)) return true;
    }
    return false;
  }

  function headingLevel(tag, articleMode) {
    const n = Number(tag.slice(1));
    // X Article 正文的 h2 对应 Markdown ##，h3 对应 ###；文章标题另外用 #。
    if (articleMode) return Math.min(6, Math.max(2, n));
    return Math.min(6, Math.max(1, n));
  }

  function blocksFromContainer(container, ctx, articleMode) {
    const blocks = [];
    let pending = [];
    const flush = () => {
      const c = trimInlines(pending);
      pending = [];
      if (c.length) blocks.push({ t: "p", c });
    };
    for (const child of container.childNodes) {
      if (child.nodeType === 3) {
        pending.push(...inlineNode(child, ctx));
        continue;
      }
      if (!isEl(child)) continue;
      const tag = tagOf(child);
      if (isUi(child)) continue;
      if (tag === "figure") {
        flush();
        const imgs = $$(child, "img").map((img) => ({ img, n: imageFromImg(img) })).filter((x) => x.n);
        for (const x of imgs) blocks.push({ t: "img", img: x.n, alt: x.img.getAttribute("alt") || "" });
        const cap = $(child, "figcaption");
        if (cap) {
          const c = trimInlines(inlineChildren(cap, ctx));
          if (c.length) blocks.push({ t: "p", c: wrapOnce("em", c), caption: true });
        }
        if (!imgs.length && !cap) {
          const inner = hasBlockChild(child) ? blocksFromContainer(child, ctx, articleMode) : [];
          blocks.push(...inner);
        }
        continue;
      }
      if (tag === "hr") {
        flush();
        blocks.push({ t: "hr" });
        continue;
      }
      if (/^h[1-6]$/.test(tag)) {
        flush();
        const c = trimInlines(inlineChildren(child, ctx));
        if (c.length) blocks.push({ t: "h", level: headingLevel(tag, articleMode), c });
        continue;
      }
      if (tag === "ul" || tag === "ol") {
        flush();
        blocks.push(listBlock(child, ctx, articleMode));
        continue;
      }
      if (tag === "blockquote") {
        flush();
        let inner = hasBlockChild(child) ? blocksFromContainer(child, ctx, articleMode) : [];
        if (!inner.length) {
          const c = trimInlines(inlineChildren(child, ctx));
          if (c.length) inner = [{ t: "p", c }];
        }
        if (inner.length) blocks.push({ t: "quote", blocks: inner });
        continue;
      }
      if (tag === "pre") {
        flush();
        const code = $(child, "code") || child;
        const langClass = (code.getAttribute("class") || "").match(/language-([\w+-]+)/);
        blocks.push({ t: "code", v: cleanText(code.textContent || "").replace(/\n$/, ""), lang: langClass ? langClass[1] : "" });
        continue;
      }
      if (tag === "img") {
        const n = imageFromImg(child);
        if (n) {
          flush();
          blocks.push({ t: "img", img: n, alt: child.getAttribute("alt") || "" });
        } else {
          pending.push(...inlineNode(child, ctx));
        }
        continue;
      }
      if (tag === "a" && $(child, "img") && !cleanText(child.textContent).trim()) {
        // 包住图片的链接（X 文章图片可点击放大）
        const n = imageFromImg($(child, "img"));
        if (n) {
          flush();
          blocks.push({ t: "img", img: n, alt: $(child, "img").getAttribute("alt") || "" });
          continue;
        }
      }
      if (isInlineBox(child) && !($(child, "img") && !cleanText(child.textContent).trim())) {
        pending.push(...inlineNode(child, ctx));
        continue;
      }
      if (isAtomicTextBlock(child)) {
        flush();
        const c = trimInlines(inlineChildren(child, ctx));
        if (c.length) blocks.push({ t: "p", c });
        continue;
      }
      if (BLOCK_TAGS.has(tag) || (hasBlockChild(child) && tag !== "a")) {
        flush();
        if (hasBlockChild(child)) {
          blocks.push(...blocksFromContainer(child, ctx, articleMode));
        } else if (tag === "div" && $(child, "img") && !cleanText(child.textContent).trim()) {
          for (const img of $$(child, "img")) {
            const n = imageFromImg(img);
            if (n) blocks.push({ t: "img", img: n, alt: img.getAttribute("alt") || "" });
          }
        } else {
          const c = trimInlines(inlineChildren(child, ctx));
          if (c.length) blocks.push({ t: "p", c });
        }
        continue;
      }
      pending.push(...inlineNode(child, ctx));
    }
    flush();
    return blocks;
  }

  function listBlock(list, ctx, articleMode) {
    const ordered = tagOf(list) === "ol";
    const start = Number(list.getAttribute("start")) || 1;
    const items = [];
    for (const li of list.children) {
      if (tagOf(li) !== "li" || isUi(li)) continue;
      const itemBlocks = [];
      let inline = [];
      const flushInline = () => {
        const c = trimInlines(inline);
        inline = [];
        if (c.length) itemBlocks.push({ t: "p", c });
      };
      for (const child of li.childNodes) {
        if (isEl(child) && (tagOf(child) === "ul" || tagOf(child) === "ol")) {
          flushInline();
          itemBlocks.push(listBlock(child, ctx, articleMode));
        } else if (isEl(child) && BLOCK_TAGS.has(tagOf(child))) {
          flushInline();
          const holder = child.ownerDocument.createElement("div");
          holder.appendChild(child.cloneNode(true));
          itemBlocks.push(...blocksFromContainer(holder, ctx, articleMode));
        } else {
          inline.push(...inlineNode(child, ctx));
        }
      }
      flushInline();
      items.push(itemBlocks);
    }
    return { t: "list", ordered, start, items };
  }

  // ---------- 推文文字 ----------

  function ownTextElement(article) {
    const legacy = $$(article, "[data-testid='tweetText']").find((el) => !inQuoted(el, article) && !closest(el, ".xvdt-root"));
    if (legacy) return legacy;
    const candidates = $$(article, TEXT_SELECTOR).filter((el) => {
      if (inQuoted(el, article)) return false;
      if (closest(el, ".xvdt-root, .xvd-root, " + ARTICLE_CARD_SELECTOR)) return false;
      if (closest(el, ARTICLE_BODY_SELECTOR)) return false;
      const parentText = el.parentElement && closest(el.parentElement, TEXT_SELECTOR);
      if (parentText && article.contains(parentText)) return false;
      return true;
    });
    return candidates[0] || null;
  }

  function coalesceInlines(nodes) {
    const out = [];
    for (const n of nodes || []) {
      if (!n) continue;
      if (n.t === "text") {
        if (!n.v) continue;
        const last = out[out.length - 1];
        if (last && last.t === "text") last.v += n.v;
        else out.push({ t: "text", v: n.v });
      } else if (n.c) {
        const inner = coalesceInlines(n.c);
        if (!inner.length) continue;
        const last = out[out.length - 1];
        if (last && last.t === n.t && (n.t === "strong" || n.t === "em" || n.t === "del")) {
          last.c = coalesceInlines([...last.c, ...inner]);
        } else {
          out.push({ ...n, c: inner });
        }
      } else {
        out.push(n);
      }
    }
    return out;
  }

  function tweetInlineToBlocks(textEl, ctx) {
    // 推文文字保留换行：以空行分段，单一换行保留。
    // v1.4.5：先合并相邻文本，并支持跨行/跨段的粗体/斜体/删除线，避免生成非法跨段 **...**。
    const inlines = coalesceInlines(inlineChildren(textEl, ctx));
    const paras = [];
    let buf = [];
    const flushPara = () => {
      const c = coalesceInlines(trimInlines(buf));
      buf = [];
      if (c.length) paras.push({ t: "p", c });
    };
    const wrapMarks = (node, marks) => {
      let cur = node;
      for (let i = marks.length - 1; i >= 0; i--) cur = { t: marks[i], c: [cur] };
      return cur;
    };
    const pushText = (v, marks) => {
      const parts = v.split(/(\n{2,})/);
      for (const part of parts) {
        if (!part) continue;
        if (/^\n{2,}$/.test(part)) {
          flushPara();
          continue;
        }
        const lines = part.split("\n");
        lines.forEach((line, i) => {
          if (i > 0) buf.push({ t: "br" });
          if (line) buf.push(marks.length ? wrapMarks({ t: "text", v: line }, marks) : { t: "text", v: line });
        });
      }
    };
    const convert = (nodes, marks) => {
      for (const n of nodes) {
        if (n.t === "text") pushText(n.v, marks);
        else if (n.t === "br") buf.push({ t: "br" });
        else if (n.t === "strong" || n.t === "em" || n.t === "del") convert(n.c || [], marks.includes(n.t) ? marks : [...marks, n.t]);
        else if (n.c && n.t !== "link" && n.t !== "code") convert(n.c, marks);
        else buf.push(marks.length ? wrapMarks(n, marks) : n);
      }
    };
    convert(inlines, []);
    flushPara();
    return paras;
  }

  function hasShowMore(article, textEl) {
    let scope = textEl;
    for (let i = 0; i < 2 && scope && scope.parentElement && scope.parentElement !== article; i++) scope = scope.parentElement;
    for (const b of $$(scope || article, "button, [role='button'], span, a")) {
      if (inQuoted(b, article)) continue;
      if (SHOW_MORE_RE.test((b.textContent || "").trim())) return true;
    }
    return false;
  }

  // ---------- 作者／时间 ----------

  function authorOf(article, status) {
    let name = "";
    let handle = "";
    const legacy = $$(article, "[data-testid='User-Name']").find((el) => !inQuoted(el, article));
    if (legacy) {
      const spans = $$(legacy, "span").map((s) => (s.textContent || "").trim());
      handle = (spans.find((s) => /^@[A-Za-z0-9_]{1,15}$/.test(s)) || "").slice(1);
      const nameLink = $$(legacy, "a").find((a) => (a.textContent || "").trim() && !/^@/.test((a.textContent || "").trim()));
      name = nameLink ? (nameLink.textContent || "").trim() : "";
      if (!name) name = spans.find((s) => s && !/^@/.test(s) && s !== "·") || "";
    }
    if (!handle) {
      const h = $$(article, "span, a").find((el) => !inQuoted(el, article) && /^@[A-Za-z0-9_]{1,15}$/.test((el.textContent || "").trim()));
      if (h) handle = (h.textContent || "").trim().slice(1);
    }
    if (!name) {
      const n = $$(article, "[dir='auto']").find((el) => {
        if (inQuoted(el, article)) return false;
        const t = (el.textContent || "").trim();
        if (!t || /^@/.test(t)) return false;
        if (!/font-semibold|font-bold/.test(el.getAttribute("class") || "")) return false;
        const a = closest(el, "a[href^='/']");
        return !!a && /^\/[A-Za-z0-9_]{1,15}\/?$/.test(a.getAttribute("href") || "");
      });
      if (n) name = (n.textContent || "").trim();
    }
    if (!handle && status && status.screenName && status.screenName !== "i") handle = status.screenName;
    return { name, handle };
  }

  function timeOf(article, status) {
    const anchors = $$(article, "a[href*='/status/']").filter((a) => !inQuoted(a, article));
    for (const a of anchors) {
      const m = (a.getAttribute("href") || "").match(STATUS_RE);
      if (status && status.id && m && m[2] !== status.id) continue;
      const time = $(a, "time");
      if (time && time.getAttribute("datetime")) return { iso: time.getAttribute("datetime"), text: (time.textContent || "").trim() };
      const txt = (a.textContent || "").trim();
      if (/·/.test(txt) && /\d/.test(txt)) return { iso: "", text: txt };
    }
    const t = $$(article, "time[datetime]").find((el) => !inQuoted(el, article));
    if (t) return { iso: t.getAttribute("datetime"), text: (t.textContent || "").trim() };
    return { iso: "", text: "" };
  }

  function formatDate(iso, text) {
    if (iso) {
      const d = new Date(iso);
      if (!isNaN(d.getTime())) {
        const pad = (n) => String(n).padStart(2, "0");
        const off = -d.getTimezoneOffset();
        const sign = off >= 0 ? "+" : "-";
        const oh = pad(Math.floor(Math.abs(off) / 60));
        const om = pad(Math.abs(off) % 60);
        return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + " (UTC" + sign + oh + ":" + om + ")";
      }
    }
    return text || "";
  }

  // ---------- 引用推文 ----------

  function quotedElement(article) {
    for (const q of $$(article, QUOTED_SELECTOR)) {
      if (q !== article && article.contains(q)) return q;
    }
    for (const inner of $$(article, "article")) {
      if (inner !== article) return inner;
    }
    return null;
  }

  function quotedStatus(q) {
    const dh = q.getAttribute("data-href") || (closest(q, "[data-href]") || q).getAttribute("data-href") || "";
    let m = dh.match(STATUS_RE);
    if (m) return { screenName: m[1], id: m[2] };
    for (const a of $$(q, "a[href*='/status/']")) {
      m = (a.getAttribute("href") || "").match(STATUS_RE);
      if (m) return { screenName: m[1], id: m[2] };
    }
    return null;
  }

  function quotedAuthor(q, st) {
    let handle = "";
    let name = "";
    const legacy = $(q, "[data-testid='User-Name']");
    if (legacy) {
      const spans = $$(legacy, "span").map((s) => (s.textContent || "").trim());
      handle = (spans.find((s) => /^@[A-Za-z0-9_]{1,15}$/.test(s)) || "").slice(1);
      name = spans.find((s) => s && !/^@/.test(s) && s !== "·") || "";
    }
    if (!handle) {
      const h = $$(q, "span, a").find((el) => /^@[A-Za-z0-9_]{1,15}$/.test((el.textContent || "").trim()));
      if (h) handle = (h.textContent || "").trim().slice(1);
    }
    if (!name) {
      const n = $$(q, "[dir='auto']").find((el) => {
        const t = (el.textContent || "").trim();
        return t && !/^@/.test(t) && /font-semibold|font-bold/.test(el.getAttribute("class") || "") && !closest(el, ARTICLE_CARD_SELECTOR);
      });
      if (n) name = (n.textContent || "").trim();
    }
    if (!handle && st) handle = st.screenName;
    return { name, handle };
  }

  function articleCardInfo(scope) {
    let card = $(scope, ARTICLE_CARD_SELECTOR) || scope;
    // 卡片内层（例如图片外框）的 class 也可能含 article-card；往上找到同时包含标题的那一层。
    while (card !== scope && card.parentElement && !$$(card, "[dir='auto']").some((el) => /headline/.test(el.getAttribute("class") || ""))) {
      card = card.parentElement;
    }
    const cover = $$(card, "img").map((img) => imageFromImg(img)).find(Boolean) || null;
    const dirs = $$(card, "[dir='auto']");
    const titleEl = dirs.find((el) => /headline|font-bold/.test(el.getAttribute("class") || "") && (el.textContent || "").trim());
    const title = titleEl ? (titleEl.textContent || "").trim() : "";
    const preview = dirs.find((el) => el !== titleEl && /font-article/.test(el.getAttribute("class") || "") && (el.textContent || "").trim());
    return { cover, title, preview: preview ? cleanText(preview.textContent || "").trim() : "" };
  }

  function extractQuoted(article, ctx) {
    const q = quotedElement(article);
    if (!q) return null;
    const st = quotedStatus(q);
    const author = quotedAuthor(q, st);
    const url = st ? "https://x.com/" + st.screenName + "/status/" + st.id : "";
    const blocks = [];
    const card = $(q, ARTICLE_CARD_SELECTOR) || ($(q, "img[alt='Article cover image']") ? q : null);
    const textEl =
      $(q, "[data-testid='tweetText']") ||
      $$(q, TEXT_SELECTOR).find((el) => !closest(el, ARTICLE_CARD_SELECTOR) && !closest(el, ".xvdt-root")) ||
      null;
    let articleTitle = "";
    if (card) {
      const info = articleCardInfo(card);
      articleTitle = info.title;
      if (info.cover) blocks.push({ t: "img", img: info.cover, alt: "cover", cover: true });
      if (info.title) blocks.push({ t: "p", c: [{ t: "strong", c: [{ t: "text", v: info.title }] }] });
      if (info.preview) blocks.push({ t: "p", c: [{ t: "text", v: info.preview }] });
    }
    if (textEl) {
      const tb = tweetInlineToBlocks(textEl, ctx);
      const onlyArticleLink = card && tb.every((b) => b.c.every((n) => n.t === "link" && /\/i\/article\//.test(n.href)));
      if (!onlyArticleLink) blocks.push(...tb);
    }
    if (!card) {
      const seen = new Set();
      for (const img of $$(q, "img")) {
        const n = imageFromImg(img);
        if (n && !seen.has(n.key)) {
          seen.add(n.key);
          blocks.push({ t: "img", img: n, alt: img.getAttribute("alt") || "" });
        }
      }
    }
    if (url && !(card && !articleTitle)) blocks.push({ t: "p", c: [{ t: "link", href: url, c: [{ t: "text", v: url }] }], quotedLink: true });
    if (!blocks.length) return null;
    // v1.4.2：引用的是 X 文章预览卡，或引用的长推文被折叠时，需要补全完整内容。
    const partialArticle = !!card;
    const truncated = !card && !!textEl && hasShowMore(q, textEl);
    return { t: "quoteTweet", author, url, blocks, articleTitle, id: st ? st.id : "", screenName: st ? st.screenName : "", partialArticle, truncated };
  }

  // ---------- X Article ----------

  function articleScopes(article) {
    return [article, closest(article, "[data-testid='cellInnerDiv']")].filter(Boolean);
  }

  function articleBodyOf(article) {
    for (const scope of articleScopes(article)) {
      for (const sel of ARTICLE_BODY_SELECTOR.split(",").map((s) => s.trim())) {
        const found = $$(scope, sel).find((el) => !inQuoted(el, article));
        if (found) {
          const inner = $$(found, "[data-article-body-html]")[0];
          return inner || found;
        }
      }
    }
    return null;
  }

  function articleTitleOf(article, body) {
    for (const scope of articleScopes(article)) {
      const t = $$(scope, ARTICLE_TITLE_SELECTOR).find((el) => !inQuoted(el, article));
      if (t && (t.textContent || "").trim()) return (t.textContent || "").trim();
      const h1 = $$(scope, "h1").find((el) => !inQuoted(el, article) && (!body || !body.contains(el)) && (el.textContent || "").trim());
      if (h1) return (h1.textContent || "").trim();
    }
    return "";
  }

  function articleCoverOf(article, body) {
    for (const scope of articleScopes(article)) {
      for (const holder of $$(scope, ARTICLE_COVER_SELECTOR)) {
        if (inQuoted(holder, article) || (body && body.contains(holder))) continue;
        const img = tagOf(holder) === "img" ? holder : $(holder, "img");
        const n = img ? imageFromImg(img) : null;
        if (n) return n;
        const m = (holder.getAttribute("style") || "").match(/https:\/\/pbs\.twimg\.com\/media\/[^"')\s]+/);
        const s = m ? normalizeImage(m[0]) : null;
        if (s) return s;
      }
    }
    return null;
  }

  function isArticleCard(article) {
    // 时间轴上的 X 文章预览卡：有文章卡但没有文章正文。
    return !articleBodyOf(article) && !!( $(article, ARTICLE_CARD_SELECTOR) || $(article, "img[alt='Article cover image']") ) && !inQuoted($(article, ARTICLE_CARD_SELECTOR) || $(article, "img[alt='Article cover image']"), article);
  }

  // ---------- 主要提取 ----------

  function extractPost(article, status) {
    const doc = article.ownerDocument;
    const ctx = { base: (doc.location && doc.location.href) || "https://x.com" };
    const st = status || {};
    const author = authorOf(article, st);
    const time = timeOf(article, st);
    const url = st.id ? "https://x.com/" + (author.handle || "i") + "/status/" + st.id : "";
    const post = {
      kind: "tweet",
      id: st.id || "",
      author,
      time,
      date: formatDate(time.iso, time.text),
      url,
      title: "",
      blocks: [],
      truncated: false,
      partialArticle: false,
      source: "dom",
    };

    const body = articleBodyOf(article);
    if (body) {
      post.kind = "article";
      post.title = articleTitleOf(article, body);
      const cover = articleCoverOf(article, body);
      if (cover) post.blocks.push({ t: "img", img: cover, alt: "cover", cover: true });
      post.blocks.push(...blocksFromContainer(body, ctx, true));
      // 文章页若文章本身引用了推文
      const quoted = extractQuoted(article, ctx);
      if (quoted) post.blocks.push(quoted);
    } else if (isArticleCard(article)) {
      post.kind = "article";
      post.partialArticle = true;
      const card = articleCardInfo(article);
      post.title = card.title;
      if (card.cover) post.blocks.push({ t: "img", img: card.cover, alt: "cover", cover: true });
      const textEl = ownTextElement(article);
      if (textEl) {
        const tb = tweetInlineToBlocks(textEl, ctx).filter((b) => !b.c.every((n) => n.t === "link" && /\/i\/article\//.test(n.href)));
        post.blocks.push(...tb);
      }
      if (card.preview) post.blocks.push({ t: "p", c: [{ t: "text", v: card.preview }], preview: true });
    } else {
      const textEl = ownTextElement(article);
      if (textEl) {
        post.blocks.push(...tweetInlineToBlocks(textEl, ctx));
        post.truncated = hasShowMore(article, textEl);
      }
      const seen = new Set();
      for (const img of $$(article, "img")) {
        if (inQuoted(img, article)) continue;
        if (closest(img, ARTICLE_CARD_SELECTOR)) continue;
        if (closest(img, ".xvdt-root, .xvd-root")) continue;
        if (textEl && textEl.contains(img)) continue;
        const n = imageFromImg(img);
        if (n && !seen.has(n.key)) {
          seen.add(n.key);
          post.blocks.push({ t: "img", img: n, alt: img.getAttribute("alt") || "" });
        }
      }
      for (const node of $$(article, "[style*='pbs.twimg.com/media/']")) {
        if (inQuoted(node, article)) continue;
        const m = (node.getAttribute("style") || "").match(/https:\/\/pbs\.twimg\.com\/media\/[^"')\s]+/);
        const n = m ? normalizeImage(m[0]) : null;
        if (n && !seen.has(n.key)) {
          seen.add(n.key);
          post.blocks.push({ t: "img", img: n, alt: "" });
        }
      }
      const quoted = extractQuoted(article, ctx);
      if (quoted) post.blocks.push(quoted);
    }
    post.images = collectImages(post.blocks);
    return post;
  }

  function collectImages(blocks, out = [], seen = new Set()) {
    for (const b of blocks || []) {
      if (b.t === "img" && !seen.has(b.img.key)) {
        seen.add(b.img.key);
        out.push(b.img);
      }
      if (b.c) collectInlineImages(b.c, out, seen);
      if (b.blocks) collectImages(b.blocks, out, seen);
      if (b.items) for (const item of b.items) collectImages(item, out, seen);
    }
    return out;
  }

  function collectInlineImages(nodes, out, seen) {
    for (const n of nodes || []) {
      if (n.t === "img" && !seen.has(n.img.key)) {
        seen.add(n.img.key);
        out.push(n.img);
      }
      if (n.c) collectInlineImages(n.c, out, seen);
    }
  }

  // 从另一份文件（例如抓回来的推文页 HTML）找出同一条推文。
  function findPostInDocument(doc, id) {
    const arts = [...doc.querySelectorAll("article")].filter((a) => !closest(a.parentElement, "article"));
    if (id) {
      const hit = arts.find((a) => {
        for (const link of a.querySelectorAll("a[href*='/status/'], [data-href*='/status/']")) {
          const m = (link.getAttribute("href") || link.getAttribute("data-href") || "").match(STATUS_RE);
          if (m && m[2] === id && !inQuoted(link, a)) return true;
        }
        return false;
      });
      if (hit) return hit;
    }
    return arts[0] || null;
  }

  // ---------- 输出：Markdown ----------

  function imageRef(img, opt) {
    if (opt && opt.imageMap && opt.imageMap.get(img.key)) return opt.imageMap.get(img.key);
    return img.url;
  }

  function wrapMd(mark, inner) {
    const m = inner.match(/^(\s*)([\s\S]*?)(\s*)$/);
    if (!m[2]) return inner;
    return m[1] + mark + m[2] + mark + m[3];
  }

  function isXEntityLink(plain, href) {
    if (!plain || !href) return false;
    if (!/^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\//i.test(href)) return false;
    return /^[@#＄$]\S+$/.test(plain);
  }

  function mdInline(nodes, opt) {
    let s = "";
    for (const n of nodes || []) {
      if (n.t === "text") s += escapeMdText(n.v);
      else if (n.t === "br") s += "  \n";
      else if (n.t === "strong") s += wrapMd("**", mdInline(n.c, opt));
      else if (n.t === "em") s += wrapMd("*", mdInline(n.c, opt));
      else if (n.t === "del") s += wrapMd("~~", mdInline(n.c, opt));
      else if (n.t === "code") s += "`" + inlineText(n.c).replace(/`/g, "'") + "`";
      else if (n.t === "link") {
        const raw = mdInline(n.c, opt);
        const m = raw.match(/^(\s*)([\s\S]*?)(\s*)$/);
        const label = m[2];
        const plain = inlineText(n.c).trim();
        if (!label) continue;
        // v1.4.5：@提及、#话题、$代码保持简洁，不再展开成冗长的 x.com/hashtag 链接。
        if (isXEntityLink(plain, n.href)) s += m[1] + label + m[3];
        else if (plain === n.href || plain === n.href.replace(/^https?:\/\//, "")) s += m[1] + "<" + n.href + ">" + m[3];
        else s += m[1] + "[" + label + "](" + escapeMdUrl(n.href) + ")" + m[3];
      } else if (n.t === "img") s += "![" + (n.alt && !/^image$/i.test(n.alt) ? n.alt : "image") + "](" + escapeMdUrl(imageRef(n.img, opt)) + ")";
    }
    return s;
  }

  function mdBlocks(blocks, opt) {
    const parts = [];
    for (const b of blocks || []) {
      if (b.t === "p") {
        let s = mdInline(b.c, opt);
        // v1.4.5：保留推文作者手写的「1. 」「- 」列表，仅避免意外变成标题或引用。
        s = s.replace(/^(\s*)(#{1,6}\s|>\s)/, (all, sp, tok) => sp + "\\" + tok);
        parts.push(s);
      } else if (b.t === "h") {
        parts.push("#".repeat(b.level) + " " + mdInline(b.c, opt).replace(/\s*\n\s*/g, " "));
      } else if (b.t === "hr") {
        parts.push("---");
      } else if (b.t === "img") {
        parts.push("![" + (b.cover ? "cover" : "image") + "](" + escapeMdUrl(imageRef(b.img, opt)) + ")");
      } else if (b.t === "code") {
        const fence = b.v.includes("```") ? "~~~~" : "```";
        parts.push(fence + (b.lang || "") + "\n" + b.v + "\n" + fence);
      } else if (b.t === "quote") {
        const inner = mdBlocks(b.blocks, opt);
        parts.push(inner.split("\n").map((l) => (l ? "> " + l : ">")).join("\n"));
      } else if (b.t === "quoteTweet") {
        const en = opt && opt.uiLang === "en";
        const label = en ? "Quoted post" : "引用推文";
        const sep = en ? ": " : "：";
        const qa = b.author || {};
        const head = [qa.name, qa.handle ? "@" + qa.handle : ""].filter(Boolean).join(" ");
        const lines = ["**" + label + (head ? sep + escapeMdText(head) : "") + "**" + (b.url ? " · <" + b.url + ">" : ""), ""];
        lines.push(mdBlocks((b.blocks || []).filter((x) => !(x.quotedLink && b.url)), opt));
        parts.push(lines.join("\n").split("\n").map((l) => (l ? "> " + l : ">")).join("\n"));
      } else if (b.t === "list") {
        parts.push(mdList(b, opt));
      }
    }
    return parts.filter((p) => p !== "").join("\n\n");
  }

  function mdList(list, opt) {
    const lines = [];
    list.items.forEach((item, i) => {
      const marker = list.ordered ? (list.start || 1) + i + ". " : "- ";
      const indent = " ".repeat(marker.length);
      const body = item
        .map((b) => (b.t === "list" ? mdList(b, opt) : mdBlocks([b], opt)))
        .filter(Boolean)
        .join("\n");
      const bodyLines = body.split("\n");
      lines.push(marker + (bodyLines[0] || ""));
      for (const l of bodyLines.slice(1)) lines.push(l ? indent + l : "");
    });
    return lines.join("\n");
  }

  function yamlString(s) {
    return '"' + String(s == null ? "" : s).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
  }

  const TRUNC_NOTE = {
    zh: "（注意：这条长推文在页面上是折叠的，以上只包含当前显示的部分文字。）",
    en: "(Note: This long post is collapsed on the page; only the currently visible text is included above.)",
  };
  const PARTIAL_NOTE = {
    zh: "（注意：这里只获取了 X 文章的预览，没有完整正文。请打开文章页再复制或导出。）",
    en: "(Note: Only the preview of this X Article was captured. Open the article page to copy or export the full text.)",
  };
  function noteOf(map, opt) {
    return opt && opt.uiLang === "en" ? map.en : map.zh;
  }

  function renderMarkdown(post, opt = {}) {
    post = post || {};
    const author = post.author || {};
    const out = [];
    if (opt.frontmatter) {
      const fm = ["---"];
      if (post.title) fm.push("title: " + yamlString(post.title));
      if (author.name) fm.push("author: " + yamlString(author.name));
      if (author.handle) fm.push("handle: " + yamlString("@" + author.handle));
      if (post.date) fm.push("date: " + yamlString(post.date));
      if (post.url) fm.push("source: " + yamlString(post.url));
      fm.push("---");
      out.push(fm.join("\n"));
    }
    if (post.title) out.push("# " + escapeMdText(post.title));
    if (!opt.frontmatter) {
      const meta = [];
      const who = [author.name ? "**" + escapeMdText(author.name) + "**" : "", author.handle ? "(@" + author.handle + ")" : ""].filter(Boolean).join(" ");
      if (who) meta.push(who);
      if (post.date) meta.push(post.date);
      if (post.url) meta.push("<" + post.url + ">");
      if (meta.length) out.push(meta.join(" · "));
    }
    const body = mdBlocks(post.blocks, opt);
    if (body) out.push(body);
    if (post.truncated) out.push("> " + noteOf(TRUNC_NOTE, opt));
    if (post.partialArticle) out.push("> " + noteOf(PARTIAL_NOTE, opt));
    return out.join("\n\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
  }

  // ---------- 输出：干净纯文本（v1.4.5：用于剪贴板 text/plain，贴到微信/记事本不出现 Markdown 转义符） ----------

  function plainInline(nodes) {
    let s = "";
    for (const n of nodes || []) {
      if (n.t === "text") s += n.v;
      else if (n.t === "br") s += "\n";
      else if (n.t === "link") {
        const raw = plainInline(n.c);
        const m = raw.match(/^(\s*)([\s\S]*?)(\s*)$/);
        const label = m[2];
        if (!label) continue;
        if (isXEntityLink(label, n.href)) s += m[1] + label + m[3];
        else if (label === n.href || label === n.href.replace(/^https?:\/\//, "") || n.href.startsWith("https://" + label.replace(/…$/, ""))) s += m[1] + n.href + m[3];
        else s += m[1] + label + " (" + n.href + ")" + m[3];
      } else if (n.c) {
        s += plainInline(n.c);
      } else if (n.t === "img") {
        if (n.img && n.img.url) s += n.img.url;
      }
    }
    return s;
  }

  function plainList(list, opt, depth = 0) {
    const pad = "  ".repeat(depth);
    const lines = [];
    list.items.forEach((item, i) => {
      const marker = list.ordered ? (list.start || 1) + i + ". " : "• ";
      const indent = pad + " ".repeat(marker.length);
      const body = item
        .map((b) => (b.t === "list" ? plainList(b, opt, depth + 1) : plainBlocks([b], opt)))
        .filter(Boolean)
        .join("\n");
      const bodyLines = body.split("\n");
      lines.push(pad + marker + (bodyLines[0] || ""));
      for (const l of bodyLines.slice(1)) lines.push(l ? indent + l : "");
    });
    return lines.join("\n");
  }

  function plainBlocks(blocks, opt) {
    const en = opt && opt.uiLang === "en";
    const parts = [];
    for (const b of blocks || []) {
      if (b.t === "p") {
        const s = plainInline(b.c).trim();
        if (s) parts.push(s);
      } else if (b.t === "h") {
        const s = plainInline(b.c).replace(/\s*\n\s*/g, " ").trim();
        if (s) parts.push(s);
      } else if (b.t === "hr") {
        parts.push("────────");
      } else if (b.t === "img") {
        if (b.img && b.img.url) parts.push((en ? "[Image] " : "[图片] ") + b.img.url);
      } else if (b.t === "code") {
        parts.push(b.v);
      } else if (b.t === "quote") {
        const inner = plainBlocks(b.blocks, opt);
        if (inner) parts.push(inner.split("\n").map((l) => (l ? "> " + l : ">")).join("\n"));
      } else if (b.t === "quoteTweet") {
        const label = en ? "Quoted post" : "引用推文";
        const sep = en ? ": " : "：";
        const qa = b.author || {};
        const head = [qa.name, qa.handle ? "@" + qa.handle : ""].filter(Boolean).join(" ");
        const lines = [label + (head ? sep + head : "") + (b.url ? " · " + b.url : "")];
        const inner = plainBlocks((b.blocks || []).filter((x) => !(x.quotedLink && b.url)), opt);
        if (inner) lines.push(inner);
        parts.push(lines.join("\n").split("\n").map((l) => (l ? "> " + l : ">")).join("\n"));
      } else if (b.t === "list") {
        parts.push(plainList(b, opt));
      }
    }
    return parts.filter(Boolean).join("\n\n");
  }

  function renderPlainText(post, opt = {}) {
    post = post || {};
    const author = post.author || {};
    const out = [];
    if (post.title) out.push(post.title);
    const meta = [];
    const who = [author.name || "", author.handle ? "(@" + author.handle + ")" : ""].filter(Boolean).join(" ");
    if (who) meta.push(who);
    if (post.date) meta.push(post.date);
    if (post.url) meta.push(post.url);
    if (meta.length) out.push(meta.join(" · "));
    const body = plainBlocks(post.blocks, opt);
    if (body) out.push(body);
    if (post.truncated) out.push(noteOf(TRUNC_NOTE, opt));
    if (post.partialArticle) out.push(noteOf(PARTIAL_NOTE, opt));
    return out.join("\n\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
  }

  // ---------- 输出：HTML ----------

  function htmlInline(nodes, opt) {
    let s = "";
    for (const n of nodes || []) {
      if (n.t === "text") s += escapeHtml(n.v).replace(/\n/g, "<br>");
      else if (n.t === "br") s += "<br>";
      else if (n.t === "strong") s += "<strong>" + htmlInline(n.c, opt) + "</strong>";
      else if (n.t === "em") s += "<em>" + htmlInline(n.c, opt) + "</em>";
      else if (n.t === "del") s += "<del>" + htmlInline(n.c, opt) + "</del>";
      else if (n.t === "code") s += "<code>" + escapeHtml(inlineText(n.c)) + "</code>";
      else if (n.t === "link") s += '<a href="' + escapeHtml(n.href) + '">' + htmlInline(n.c, opt) + "</a>";
      else if (n.t === "img") s += '<img src="' + escapeHtml(imageRef(n.img, opt)) + '" alt="' + escapeHtml(n.alt || "image") + '">';
    }
    return s;
  }

  function htmlBlocks(blocks, opt) {
    const out = [];
    for (const b of blocks || []) {
      if (b.t === "p") out.push("<p>" + htmlInline(b.c, opt) + "</p>");
      else if (b.t === "h") out.push("<h" + b.level + ">" + htmlInline(b.c, opt) + "</h" + b.level + ">");
      else if (b.t === "hr") out.push("<hr>");
      else if (b.t === "img") out.push('<p><img src="' + escapeHtml(imageRef(b.img, opt)) + '" alt="' + (b.cover ? "cover" : "image") + '"></p>');
      else if (b.t === "code") out.push("<pre><code" + (b.lang ? ' class="language-' + escapeHtml(b.lang) + '"' : "") + ">" + escapeHtml(b.v) + "</code></pre>");
      else if (b.t === "quote") out.push("<blockquote>" + htmlBlocks(b.blocks, opt) + "</blockquote>");
      else if (b.t === "quoteTweet") {
        const en = opt && opt.uiLang === "en";
        const label = en ? "Quoted post" : "引用推文";
        const sep = en ? ": " : "：";
        const qa = b.author || {};
        const head = [qa.name, qa.handle ? "@" + qa.handle : ""].filter(Boolean).map(escapeHtml).join(" ");
        out.push(
          "<blockquote><p><strong>" + label + (head ? sep + head : "") + "</strong>" + (b.url ? ' · <a href="' + escapeHtml(b.url) + '">' + escapeHtml(b.url) + "</a>" : "") + "</p>" + htmlBlocks((b.blocks || []).filter((x) => !(x.quotedLink && b.url)), opt) + "</blockquote>"
        );
      } else if (b.t === "list") {
        const tag = b.ordered ? "ol" : "ul";
        const startAttr = b.ordered && b.start && b.start !== 1 ? ' start="' + b.start + '"' : "";
        out.push("<" + tag + startAttr + ">" + b.items.map((item) => "<li>" + htmlListItem(item, opt) + "</li>").join("") + "</" + tag + ">");
      }
    }
    return out.join("\n");
  }

  function htmlListItem(item, opt) {
    if (item.length === 1 && item[0].t === "p") return htmlInline(item[0].c, opt);
    return item.map((b) => (b.t === "p" ? htmlInline(b.c, opt) : htmlBlocks([b], opt))).join("");
  }

  function renderHtml(post, opt = {}) {
    post = post || {};
    const author = post.author || {};
    const out = ['<meta charset="utf-8"><!--StartFragment--><article>'];
    if (post.title) out.push("<h1>" + escapeHtml(post.title) + "</h1>");
    const meta = [];
    const who = [author.name ? "<strong>" + escapeHtml(author.name) + "</strong>" : "", author.handle ? "(@" + escapeHtml(author.handle) + ")" : ""].filter(Boolean).join(" ");
    if (who) meta.push(who);
    if (post.date) meta.push(escapeHtml(post.date));
    if (post.url) meta.push('<a href="' + escapeHtml(post.url) + '">' + escapeHtml(post.url) + "</a>");
    if (meta.length) out.push("<p>" + meta.join(" · ") + "</p>");
    out.push(htmlBlocks(post.blocks, opt));
    if (post.truncated) out.push("<p><em>" + escapeHtml(noteOf(TRUNC_NOTE, opt)) + "</em></p>");
    if (post.partialArticle) out.push("<p><em>" + escapeHtml(noteOf(PARTIAL_NOTE, opt)) + "</em></p>");
    out.push("</article><!--EndFragment-->");
    return out.filter(Boolean).join("\n");
  }


  // ---------- v1.4.2：用公开接口（FxTwitter）返回的完整数据补全折叠长推文 / X 文章 ----------

  function fxImage(raw) {
    const n = normalizeImage(raw);
    if (n) return n;
    return null;
  }

  function fxEntityMap(content) {
    const map = new Map();
    const em = content && content.entityMap;
    if (Array.isArray(em)) {
      em.forEach((e, i) => {
        if (!e) return;
        const key = e.key !== undefined ? e.key : i;
        map.set(String(key), e.value || e);
      });
    } else if (em && typeof em === "object") {
      for (const k of Object.keys(em)) {
        const e = em[k];
        if (e) map.set(String(k), e.value || e);
      }
    }
    return map;
  }

  function fxMediaIndex(article) {
    const map = new Map();
    for (const m of (article && article.media_entities) || []) {
      if (!m) continue;
      const info = m.media_info || {};
      const url = info.original_img_url || m.media_url_https || m.url || "";
      if (m.media_id) map.set(String(m.media_id), { url, info });
      if (m.id) map.set(String(m.id), { url, info });
    }
    return map;
  }

  function wrapStyle(node, style) {
    const st = String(style || "").toUpperCase();
    if (st === "BOLD") return { t: "strong", c: [node] };
    if (st === "ITALIC") return { t: "em", c: [node] };
    if (st === "STRIKETHROUGH") return { t: "del", c: [node] };
    return node;
  }

  // 只允许 http(s) 链接；javascript:/data:/vbscript: 等一律当纯文本展开。
  function safeHttpUrl(url) {
    const raw = String(url || "").trim();
    if (!raw) return "";
    try {
      const abs = absoluteUrl(raw, "https://x.com") || raw;
      const u = new URL(abs);
      if (u.protocol === "http:" || u.protocol === "https:") return u.href;
    } catch {
      /* ignore */
    }
    return "";
  }

  // 切分点落在 UTF-16 代理对中间时，挪到完整 emoji 之后，避免拆成乱码。
  function safeCutIndex(text, i) {
    const len = text.length;
    let n = Math.max(0, Math.min(len, Number(i) || 0));
    if (n > 0 && n < len) {
      const c = text.charCodeAt(n);
      const p = text.charCodeAt(n - 1);
      if (c >= 0xdc00 && c <= 0xdfff && p >= 0xd800 && p <= 0xdbff) n += 1;
    }
    return n;
  }

  // 把 Draft.js block 的文字按 inlineStyleRanges / entityRanges 切成行内节点。
  function fxInline(block, entities) {
    const text = String(block.text || "");
    const len = text.length;
    const styles = (block.inlineStyleRanges || []).filter((r) => r && r.length > 0);
    const ranges = (block.entityRanges || []).filter((r) => r && r.length > 0);
    const points = new Set([0, len]);
    for (const r of [...styles, ...ranges]) {
      points.add(safeCutIndex(text, r.offset));
      points.add(safeCutIndex(text, (Number(r.offset) || 0) + (Number(r.length) || 0)));
    }
    const cuts = [...points].sort((a, b) => a - b);
    const out = [];
    for (let i = 0; i < cuts.length - 1; i++) {
      const a = cuts[i];
      const b = cuts[i + 1];
      if (b <= a) continue;
      const piece = text.slice(a, b);
      const active = styles.filter((r) => {
        const ro = safeCutIndex(text, r.offset);
        const re = safeCutIndex(text, (Number(r.offset) || 0) + (Number(r.length) || 0));
        return ro <= a && re >= b;
      }).map((r) => String(r.style || "").toUpperCase());
      let node;
      // CODE 与 DOM 路径一致：{t:'code', c:[{t:'text',v}]}，避免 Markdown/HTML 丢字。
      if (active.includes("CODE")) node = { t: "code", c: [{ t: "text", v: piece }] };
      else node = { t: "text", v: piece };
      for (const st of ["STRIKETHROUGH", "ITALIC", "BOLD"]) if (active.includes(st)) node = wrapStyle(node, st);
      const ent = ranges.find((r) => {
        const ro = safeCutIndex(text, r.offset);
        const re = safeCutIndex(text, (Number(r.offset) || 0) + (Number(r.length) || 0));
        return ro <= a && re >= b;
      });
      if (ent) {
        const e = entities.get(String(ent.key));
        const url = e && e.data && (e.data.url || e.data.href);
        if (e && String(e.type).toUpperCase() === "LINK" && url) {
          const safe = safeHttpUrl(url);
          if (safe) node = { t: "link", href: safe, c: [node] };
          // 危险协议：保持纯文本，不生成 javascript:/data: href
        }
      }
      // 合并相邻同样式文本
      const last = out[out.length - 1];
      if (last && last.t === "text" && node.t === "text") last.v += node.v;
      else out.push(node);
    }
    return out;
  }

  function fxMarkdownToBlocks(md) {
    const lines = String(md || "").replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    let para = [];
    let code = null;
    const flush = () => {
      if (para.length) out.push({ t: "p", c: [{ t: "text", v: para.join("\n") }] });
      para = [];
    };
    for (const line of lines) {
      if (/^\s*(```|~~~)/.test(line)) {
        if (code) {
          out.push({ t: "code", v: code.lines.join("\n"), lang: code.lang });
          code = null;
        } else {
          flush();
          code = { lines: [], lang: line.replace(/^\s*(```|~~~)/, "").trim() };
        }
        continue;
      }
      if (code) {
        code.lines.push(line);
        continue;
      }
      const h = line.match(/^(#{1,6})\s+(.*)$/);
      if (h) {
        flush();
        out.push({ t: "h", level: Math.min(6, Math.max(2, h[1].length)), c: [{ t: "text", v: h[2] }] });
        continue;
      }
      if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
        flush();
        out.push({ t: "hr" });
        continue;
      }
      if (!line.trim()) {
        flush();
        continue;
      }
      para.push(line);
    }
    if (code) out.push({ t: "code", v: code.lines.join("\n"), lang: code.lang });
    flush();
    return out;
  }

  function fxAtomic(block, entities, media) {
    const out = [];
    for (const r of block.entityRanges || []) {
      const e = entities.get(String(r.key));
      if (!e) continue;
      const type = String(e.type || "").toUpperCase();
      const data = e.data || {};
      if (type === "MEDIA") {
        for (const item of data.mediaItems || []) {
          const hit = media.get(String(item.mediaId));
          const img = hit ? fxImage(hit.url) : null;
          if (img) out.push({ t: "img", img, alt: "" });
        }
      } else if (type === "DIVIDER") {
        out.push({ t: "hr" });
      } else if (type === "MARKDOWN" || type === "CODE") {
        if (typeof data.markdown === "string") out.push(...fxMarkdownToBlocks(data.markdown));
        else if (typeof data.code === "string") out.push({ t: "code", v: data.code, lang: data.language || "" });
      } else if (type === "TWEET") {
        const id = data.tweetId || data.id;
        if (id) {
          const url = "https://x.com/i/status/" + id;
          out.push({ t: "p", c: [{ t: "link", href: url, c: [{ t: "text", v: url }] }] });
        }
      } else if (type === "LINK" && data.url) {
        out.push({ t: "p", c: [{ t: "link", href: data.url, c: [{ t: "text", v: data.url }] }] });
      }
    }
    return out;
  }

  // Draft.js article.content → 内部块。返回 { blocks, count }。
  function fxArticleBlocks(article) {
    const content = (article && article.content) || {};
    const entities = fxEntityMap(content);
    const media = fxMediaIndex(article);
    const blocks = [];
    let list = null;
    const src = Array.isArray(content.blocks) ? content.blocks : [];
    for (const b of src) {
      if (!b) continue;
      const type = String(b.type || "unstyled");
      if (type === "unordered-list-item" || type === "ordered-list-item") {
        const ordered = type === "ordered-list-item";
        if (!list || list.ordered !== ordered) {
          list = { t: "list", ordered, items: [] };
          blocks.push(list);
        }
        list.items.push([{ t: "p", c: fxInline(b, entities) }]);
        continue;
      }
      list = null;
      if (type === "atomic") {
        blocks.push(...fxAtomic(b, entities, media));
        continue;
      }
      const text = String(b.text || "");
      if (type === "header-one" || type === "header-two") {
        if (text.trim()) blocks.push({ t: "h", level: 2, c: fxInline(b, entities) });
        continue;
      }
      if (/^header-/.test(type)) {
        if (text.trim()) blocks.push({ t: "h", level: 3, c: fxInline(b, entities) });
        continue;
      }
      if (type === "blockquote") {
        const last = blocks[blocks.length - 1];
        const para = { t: "p", c: fxInline(b, entities) };
        if (last && last.t === "quote") last.blocks.push(para);
        else blocks.push({ t: "quote", blocks: [para] });
        continue;
      }
      if (type === "code-block") {
        // v1.4.5：Draft.js 逐行存储代码块，连续 code-block 合并为同一个代码块。
        const lang = (b.data && b.data.language) || "";
        const last = blocks[blocks.length - 1];
        if (last && last.t === "code" && (!lang || !last.lang || last.lang === lang)) {
          last.v += "\n" + text;
          if (!last.lang && lang) last.lang = lang;
        } else {
          blocks.push({ t: "code", v: text, lang });
        }
        continue;
      }
      if (!text.trim() && !(b.entityRanges || []).length) continue; // 空段落只是间距
      blocks.push({ t: "p", c: fxInline(b, entities) });
    }
    return { blocks, count: src.length };
  }

  function fxArticleHasContent(article) {
    return !!(article && article.content && Array.isArray(article.content.blocks) && article.content.blocks.length);
  }

  function fxTweetBlocks(tweet) {
    const blocks = [];
    let clean = String(tweet.text || "");
    const facets = (tweet.raw_text && tweet.raw_text.facets) || [];
    for (const f of facets) {
      if (f && f.type === "url" && f.original && f.replacement) clean = clean.split(f.original).join(f.replacement);
    }
    // 去掉结尾的媒体 / 引用 / 文章链接（它们会单独呈现）
    clean = clean.replace(/\s*(https?:\/\/t\.co\/\w+|https?:\/\/pic\.(?:x|twitter)\.com\/\w+|https?:\/\/(?:x|twitter)\.com\/i\/article\/\d+)\s*$/g, "");
    clean = clean.replace(/\r\n?/g, "\n");
    for (const para of clean.split(/\n{2,}/)) {
      if (!para.trim()) continue;
      const c = [];
      para.split("\n").forEach((line, i) => {
        if (i > 0) c.push({ t: "br" });
        if (line) c.push({ t: "text", v: line });
      });
      blocks.push({ t: "p", c });
    }
    const photos = (tweet.media && (tweet.media.photos || (tweet.media.all || []).filter((m) => m.type === "photo"))) || [];
    for (const p of photos) {
      const img = fxImage(p.url);
      if (img) blocks.push({ t: "img", img, alt: p.altText || "" });
    }
    return blocks;
  }

  function fxAuthor(tweet, fallback) {
    const a = (tweet && tweet.author) || {};
    return { name: a.name || (fallback && fallback.name) || "", handle: a.screen_name || (fallback && fallback.handle) || "" };
  }

  function fxDate(tweet) {
    const iso = tweet && tweet.created_at;
    if (typeof iso !== "string" || !iso.trim()) return "";
    try {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return "";
      return formatDate(d.toISOString(), "") || "";
    } catch {
      return "";
    }
  }

  // 把 FxTwitter tweet 转成与 extractPost 相同结构的 post。
  function postFromFxTweet(tweet, base) {
    if (!tweet) return null;
    const author = fxAuthor(tweet, base && base.author);
    const id = String(tweet.id || (base && base.id) || "");
    const post = {
      kind: "tweet",
      id,
      author,
      time: { iso: tweet.created_at || "", text: "" },
      date: fxDate(tweet) || (base && base.date) || "",
      url: id ? "https://x.com/" + (author.handle || "i") + "/status/" + id : (base && base.url) || "",
      title: "",
      blocks: [],
      truncated: false,
      partialArticle: false,
      source: "fxtwitter",
    };
    if (fxArticleHasContent(tweet.article)) {
      post.kind = "article";
      post.title = tweet.article.title || "";
      const coverUrl = tweet.article.cover_media && tweet.article.cover_media.media_info && tweet.article.cover_media.media_info.original_img_url;
      const cover = coverUrl ? fxImage(coverUrl) : null;
      if (cover) post.blocks.push({ t: "img", img: cover, alt: "cover", cover: true });
      post.blocks.push(...fxArticleBlocks(tweet.article).blocks);
    } else {
      post.blocks.push(...fxTweetBlocks(tweet));
    }
    if (tweet.quote) {
      const q = tweet.quote;
      const qa = fxAuthor(q, null);
      const qid = String(q.id || "");
      const qurl = qid ? "https://x.com/" + (qa.handle || "i") + "/status/" + qid : q.url || "";
      const qb = [];
      let articleTitle = "";
      if (fxArticleHasContent(q.article)) {
        articleTitle = q.article.title || "";
        const coverUrl = q.article.cover_media && q.article.cover_media.media_info && q.article.cover_media.media_info.original_img_url;
        const cover = coverUrl ? fxImage(coverUrl) : null;
        if (cover) qb.push({ t: "img", img: cover, alt: "cover", cover: true });
        if (articleTitle) qb.push({ t: "p", c: [{ t: "strong", c: [{ t: "text", v: articleTitle }] }] });
        qb.push(...fxArticleBlocks(q.article).blocks);
      } else {
        qb.push(...fxTweetBlocks(q));
      }
      if (qurl) qb.push({ t: "p", c: [{ t: "link", href: qurl, c: [{ t: "text", v: qurl }] }], quotedLink: true });
      post.blocks.push({ t: "quoteTweet", author: qa, url: qurl, blocks: qb, articleTitle, id: qid, screenName: qa.handle, partialArticle: !!(q.article && !fxArticleHasContent(q.article)), truncated: false });
    }
    post.images = collectImages(post.blocks);
    return post;
  }

  function quotedBlockOf(post) {
    return ((post && post.blocks) || []).find((b) => b.t === "quoteTweet") || null;
  }

  // 判断 DOM 提取结果是否可能不完整，需要向公开接口补全。
  function needsRemoteFull(post) {
    if (!post) return true;
    if (post.truncated || post.partialArticle) return true;
    const q = quotedBlockOf(post);
    if (q && (q.partialArticle || q.truncated)) return true;
    return false;
  }

  // 用接口数据补全 post：主体不完整时整体替换；只有引用不完整时只替换引用部分。
  function mergeFxPost(post, tweet) {
    const remote = postFromFxTweet(tweet, post);
    if (!remote) return post;
    if (!post) return remote;
    const mainIncomplete = post.truncated || post.partialArticle || !post.blocks.length;
    if (mainIncomplete) {
      remote.author = { name: post.author.name || remote.author.name, handle: post.author.handle || remote.author.handle };
      if (post.date && !remote.date) remote.date = post.date;
      if (post.url) remote.url = post.url;
      // 接口没有给出引用文章全文时，保留 DOM 的引用并标记。
      const rq = quotedBlockOf(remote);
      const pq = quotedBlockOf(post);
      if (pq && !rq && !tweet.quote) remote.blocks.push(pq);
      remote.images = collectImages(remote.blocks);
      return remote;
    }
    const pq = quotedBlockOf(post);
    const rq = quotedBlockOf(remote);
    if (pq && rq && (pq.partialArticle || pq.truncated)) {
      if (rq.partialArticle && pq.partialArticle) return post;
      pq.blocks = rq.blocks;
      pq.articleTitle = rq.articleTitle || pq.articleTitle;
      pq.author = { name: pq.author.name || rq.author.name, handle: pq.author.handle || rq.author.handle };
      pq.partialArticle = !!rq.partialArticle;
      pq.truncated = false;
      post.images = collectImages(post.blocks);
    }
    return post;
  }

  const api = {
    extractPost,
    postFromFxTweet,
    needsRemoteFull,
    mergeFxPost,
    fxArticleBlocks,
    renderMarkdown,
    renderPlainText,
    renderHtml,
    normalizeImage,
    findPostInDocument,
    collectImages,
    articleBodyOf,
  };
  global.XVDPost = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
