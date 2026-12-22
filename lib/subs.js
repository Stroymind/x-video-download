// v1.5.0：视频双语字幕的纯函数工具（不联网，可在 Node 中测试）。
// 包含：HLS 播放列表解析、WebVTT 解析、语音识别结果转字幕、断句合并、SRT 生成。

// 解析 HLS 主播放列表：取出音轨、字幕轨与视频流。
export function parseMasterPlaylist(text, baseUrl) {
  const lines = String(text || "").split(/\r?\n/);
  const audio = [];
  const subtitles = [];
  const streams = [];
  const attrs = (line) => {
    const out = {};
    const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
    let m;
    while ((m = re.exec(line))) out[m[1]] = m[3] !== undefined ? m[3] : m[2];
    return out;
  };
  const abs = (u) => {
    try {
      return new URL(u, baseUrl).href;
    } catch {
      return "";
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith("#EXT-X-MEDIA:")) {
      const a = attrs(line.slice(13));
      if (!a.URI) continue;
      const entry = { group: a["GROUP-ID"] || "", name: a.NAME || "", lang: (a.LANGUAGE || "").toLowerCase(), uri: abs(a.URI) };
      if (a.TYPE === "AUDIO") {
        const bitrate = Number((entry.uri.match(/\/mp4a\/(\d+)\//) || entry.group.match(/(\d+)/) || [])[1]) || 0;
        audio.push({ ...entry, bitrate });
      } else if (a.TYPE === "SUBTITLES") {
        subtitles.push(entry);
      }
    } else if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const a = attrs(line.slice(18));
      let next = "";
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j].trim();
        if (l && !l.startsWith("#")) {
          next = l;
          break;
        }
      }
      if (next) streams.push({ bandwidth: Number(a.BANDWIDTH) || 0, resolution: a.RESOLUTION || "", audio: a.AUDIO || "", uri: abs(next) });
    }
  }
  audio.sort((x, y) => x.bitrate - y.bitrate);
  streams.sort((x, y) => x.bandwidth - y.bandwidth);
  return { audio, subtitles, streams };
}

// 解析媒体播放列表：初始化段（EXT-X-MAP）与所有分段。
export function parseMediaPlaylist(text, baseUrl) {
  const lines = String(text || "").split(/\r?\n/);
  let init = "";
  const segments = [];
  let duration = 0;
  let pending = 0;
  const abs = (u) => {
    try {
      return new URL(u, baseUrl).href;
    } catch {
      return "";
    }
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-MAP:")) {
      const m = line.match(/URI="([^"]+)"/);
      if (m) init = abs(m[1]);
    } else if (line.startsWith("#EXTINF:")) {
      pending = parseFloat(line.slice(8)) || 0;
    } else if (!line.startsWith("#")) {
      segments.push({ uri: abs(line), duration: pending });
      duration += pending;
      pending = 0;
    }
  }
  return { init, segments, duration };
}

function parseTimestamp(ts) {
  const m = String(ts).trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/);
  if (!m) return NaN;
  return (Number(m[1]) || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, "0")) / 1000;
}

// 解析 WebVTT（可多段拼接），支持 X-TIMESTAMP-MAP 偏移。
export function parseVtt(text) {
  const cues = [];
  const src = String(text || "").replace(/\r\n?/g, "\n");
  let offset = 0;
  const map = src.match(/X-TIMESTAMP-MAP=([^\n]+)/);
  if (map) {
    const mpeg = map[1].match(/MPEGTS:(\d+)/);
    const local = map[1].match(/LOCAL:([\d:.]+)/);
    if (mpeg) offset = Number(mpeg[1]) / 90000 - (local ? parseTimestamp(local[1]) || 0 : 0);
    if (!Number.isFinite(offset) || Math.abs(offset) > 86400) offset = 0;
  }
  for (const block of src.split(/\n{2,}/)) {
    const lines = block.split("\n");
    const idx = lines.findIndex((l) => l.includes("-->"));
    if (idx < 0) continue;
    const [a, b] = lines[idx].split("-->");
    const start = parseTimestamp(a);
    const end = parseTimestamp(String(b).trim().split(/\s+/)[0]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const textLines = lines.slice(idx + 1).join("\n").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").trim();
    if (!textLines) continue;
    const adjStart = Math.max(0, start - offset);
    const adjEnd = Math.max(adjStart + 0.2, end - offset);
    cues.push({ start: adjStart, end: adjEnd, text: textLines });
  }
  return dedupeCues(cues);
}

function dedupeCues(cues) {
  cues.sort((x, y) => x.start - y.start);
  const out = [];
  for (const c of cues) {
    const last = out[out.length - 1];
    if (last && last.text === c.text && c.start - last.end < 0.05) {
      last.end = Math.max(last.end, c.end);
      continue;
    }
    out.push({ ...c });
  }
  return out;
}

// 把 Whisper / OpenAI 兼容接口的 verbose_json 结果转成字幕条目。
export function cuesFromTranscription(json) {
  const segs = Array.isArray(json && json.segments) ? json.segments : [];
  const cues = [];
  for (const s of segs) {
    if (!s || typeof s !== "object") continue;
    const text = String(s.text || "").replace(/\s+/g, " ").trim();
    const start = Number(s.start);
    const end = Number(s.end);
    if (!text || !Number.isFinite(start) || !Number.isFinite(end) || start < 0) continue;
    // 过滤 Whisper 常见的静音幻觉
    if (typeof s.no_speech_prob === "number" && s.no_speech_prob > 0.85 && (s.avg_logprob ?? 0) < -0.8) continue;
    cues.push({ start, end: Math.max(end, start + 0.3), text });
  }
  if (!cues.length && json && typeof json.text === "string" && json.text.trim()) {
    const d = Number(json.duration) || 5;
    cues.push({ start: 0, end: d, text: json.text.trim() });
  }
  return splitLongCues(dedupeCues(cues));
}

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;

// 过长的字幕按标点拆开，按字数比例分配时间，避免一屏塞满。
export function splitLongCues(cues, maxLatin = 84, maxCjk = 32) {
  const out = [];
  for (const c of cues) {
    const cjk = CJK_RE.test(c.text);
    const limit = cjk ? maxCjk : maxLatin;
    if (c.text.length <= limit) {
      out.push(c);
      continue;
    }
    const parts = c.text.split(cjk ? /(?<=[。！？；，、])/ : /(?<=[.!?;,])\s+/).filter((p) => p.trim());
    const chunks = [];
    let buf = "";
    for (const p of parts) {
      if (buf && (buf + p).length > limit) {
        chunks.push(buf.trim());
        buf = "";
      }
      buf += (buf && !cjk ? " " : "") + p;
    }
    if (buf.trim()) chunks.push(buf.trim());
    if (chunks.length <= 1) {
      out.push(c);
      continue;
    }
    const total = chunks.reduce((n, s) => n + s.length, 0) || 1;
    let t = c.start;
    const span = c.end - c.start;
    chunks.forEach((text, i) => {
      const end = i === chunks.length - 1 ? c.end : t + (span * text.length) / total;
      out.push({ start: t, end, text });
      t = end;
    });
  }
  return out;
}

// 根据原文语言决定对照的另一种语言：中文视频配英文，其他配用户选的译文语言（默认简体中文）。
export function pairTargetLang(sourceLang, preferred) {
  const src = String(sourceLang || "").toLowerCase();
  const pref = preferred === "zh-TW" || preferred === "en" ? preferred : "zh-CN";
  const isZh = /^(zh|chinese|mandarin|cantonese|yue)/.test(src);
  const isEn = /^(en|english)/.test(src);
  if (pref === "en") return isEn ? "zh-CN" : "en";
  return isZh ? "en" : pref;
}

// 依据字幕文字猜测语言（接口没有返回语言时使用）。
export function guessLang(cues) {
  const text = cues.map((c) => c.text).join(" ");
  const han = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  const kana = (text.match(/[\u3040-\u30ff]/g) || []).length;
  const hangul = (text.match(/[\uac00-\ud7af]/g) || []).length;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  if (kana > 2) return "ja";
  if (hangul > 2) return "ko";
  if (han > latin / 3) return "zh";
  return "en";
}

function srtTime(sec) {
  const ms = Math.max(0, Math.round(sec * 1000));
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}

// 生成双语 SRT：译文在上、原文在下。
export function buildSrt(cues) {
  return (
    cues
      .map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${[c.dst, c.text].filter(Boolean).join("\n")}`)
      .join("\n\n") + "\n"
  );
}

// 把很多段文字分组，让每次批量翻译请求的大小受控。
export function chunkTexts(texts, maxChars = 4500, maxItems = 80) {
  const groups = [];
  let cur = [];
  let size = 0;
  texts.forEach((text, index) => {
    const clean = String(text || "").replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
    const len = encodeURIComponent(clean).length + 3;
    if (cur.length && (size + len > maxChars || cur.length >= maxItems)) {
      groups.push(cur);
      cur = [];
      size = 0;
    }
    cur.push({ text, index });
    size += len;
  });
  if (cur.length) groups.push(cur);
  return groups;
}
