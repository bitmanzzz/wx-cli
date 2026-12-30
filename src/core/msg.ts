/** 微信 4.x 消息类型与内容解析（不依赖微信内部 tokenizer） */

export function typeCode(t: number): number {
  return t >>> 0 === t ? t : t >>> 0;
}

const TYPE_NAMES: Record<number, string> = {
  1: "文本",
  3: "图片",
  34: "语音",
  42: "名片",
  43: "视频",
  47: "表情",
  48: "位置",
  49: "链接/文件",
  50: "通话",
  10000: "系统",
  10002: "撤回",
};

const TYPE_IDS: Record<number, string> = {
  1: "text",
  3: "image",
  34: "voice",
  42: "card",
  43: "video",
  47: "sticker",
  48: "location",
  49: "appmsg",
  50: "call",
  10000: "system",
  10002: "revoke",
};

export function typeId(t: number): string {
  return TYPE_IDS[typeCode(t)] ?? `type_${typeCode(t)}`;
}

export function fmtType(t: number): string {
  return TYPE_NAMES[typeCode(t)] ?? `type=${typeCode(t)}`;
}

/** WCDB_CT_message_content / WCDB_CT_source == 4 表示 zstd 压缩 */
export function decompressMessage(data: Uint8Array | string | null, ct: number): string {
  if (data === null || data === undefined) return "";
  if (typeof data === "string") return data;
  const buf = Buffer.from(data);
  if (ct === 4 && buf.length > 0) {
    try {
      return Buffer.from(Bun.zstdDecompressSync(buf)).toString("utf8");
    } catch {}
  }
  return buf.toString("utf8");
}

/** 会话摘要同样可能是 zstd 压缩 */
export function decompressAuto(data: Uint8Array | string | null): string {
  if (data === null || data === undefined) return "";
  if (typeof data === "string") return data;
  const buf = Buffer.from(data);
  if (buf.length === 0) return "";
  try {
    return Buffer.from(Bun.zstdDecompressSync(buf)).toString("utf8");
  } catch {}
  return buf.toString("utf8");
}

/** 群消息内容带 `wxid:\n` 前缀，展示时去掉 */
export function stripGroupPrefix(s: string): string {
  const i = s.indexOf(":\n");
  return i >= 0 ? s.slice(i + 2) : s;
}

/** 仅在前缀形如 `wxid/username:\n`（允许群摘要前导 `:`）时剥离，避免误伤普通正文 */
const SAFE_GROUP_PREFIX_RE = /^:?[A-Za-z0-9_@.-]{1,128}:\n/;

export function stripSafeGroupPrefix(s: string): string {
  return s.replace(SAFE_GROUP_PREFIX_RE, "");
}

/** 单遍 XML 实体反转义，避免二次展开 `&amp;lt;` */
export function decodeXmlEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|quot|apos|amp);/g, (full, ent: string) => {
    switch (ent) {
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      case "amp":
        return "&";
      default: {
        const code = ent.startsWith("#x")
          ? Number.parseInt(ent.slice(2), 16)
          : Number.parseInt(ent.slice(1), 10);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return full;
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
    }
  });
}

export function extractXmlText(xml: string, tag: string): string | null {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`);
  const m = re.exec(xml);
  if (!m) return null;
  const raw = m[1]!.trim();
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(raw);
  if (cdata) return cdata[1]!.replace(/<!\[CDATA\[|\]\]>/g, "").trim();
  return decodeXmlEntities(raw.replace(/<!\[CDATA\[|\]\]>/g, "")).trim();
}

export function normalizeServerId(raw: string | number | bigint | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s) || /^0+$/.test(s)) return null;
  return s;
}

export function sanitizeUsername(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.trim();
  if (!s || s.length > 128) return null;
  if (/[\s<>'"\u0000-\u001f]/.test(s)) return null;
  return s;
}

export type ReplyTo = {
  /** 被引用消息的可靠 64 位服务端 ID（字符串防精度丢失）；缺失或无效时为 null */
  server_id: string | null;
  /** 通过 server_id 在同会话精确反查到的 local_id；未查到时为 null，不猜测 */
  local_id: number | null;
  /** 被引用发言人的展示名（群昵称 > 通讯录备注/昵称 > refermsg.displayname）；缺失时为 null */
  sender: string | null;
  /** 被引用发言人的可靠 username/wxid；缺失时不从展示名或相邻消息猜测，为 null */
  sender_username: string | null;
  /** 被引用消息原文（已反转义、剥离群前缀、展开嵌套引用）；缺失时为 null */
  quoted: string | null;
  /** 被引用消息类型码；缺失时为 null */
  type_code: number | null;
  /** 被引用消息类型标识；缺失时为 null */
  type_id: string | null;
};

export type Mention = {
  /** 被提及人的可靠 username/wxid（来自 <atuserlist>；仅文本 @ 命中时为 null，不猜测归属） */
  username: string | null;
  /** 人类可读展示名（群昵称 > 通讯录备注/昵称 > 文本 @ 名 / username；@所有人 为 "所有人"） */
  display: string;
  /** 是否为 @所有人（notify@all / announcement@all / @所有人） */
  is_all: boolean;
};

export type ReferMsgInfo = {
  type: number | null;
  svrid: string | null;
  fromusr: string | null;
  chatusr: string | null;
  displayname: string | null;
  quoted: string | null;
};

export type AppmsgInfo = {
  type: number | null;
  title: string | null;
  url: string | null;
  summary: string | null;
  referSender: string | null;
  referContent: string | null;
  refer: ReferMsgInfo | null;
};

function parsePositiveInt(raw: string | null): number | null {
  if (!raw || !/^-?\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? typeCode(n) : null;
}

function appmsgLabel(type: number | null): string {
  switch (type) {
    case 5:
      return "[链接]";
    case 6:
      return "[文件]";
    case 19:
      return "[聊天记录]";
    case 33:
    case 36:
      return "[小程序]";
    case 51:
      return "[视频号]";
    case 57:
      return "[引用]";
    case 2000:
      return "[转账]";
    case 2001:
      return "[红包]";
    default:
      return "[链接/文件]";
  }
}

function mediaPlaceholder(t: number | null): string | null {
  switch (t) {
    case 3:
      return "[图片]";
    case 34:
      return "[语音]";
    case 42:
      return "[名片]";
    case 43:
      return "[视频]";
    case 47:
      return "[表情]";
    case 48:
      return "[位置]";
    case 50:
      return "[通话]";
    default:
      return null;
  }
}

function parseReferQuoted(rawContent: string | null, referType: number | null, depth: number): string | null {
  if (depth > 4) return null;
  let text = rawContent ? stripSafeGroupPrefix(rawContent).trim() : "";
  if (!text) return mediaPlaceholder(referType);

  if (!text.includes("<appmsg") && text.includes("&lt;appmsg")) {
    text = stripSafeGroupPrefix(decodeXmlEntities(text)).trim();
  }

  if (referType === 49 || text.includes("<appmsg")) {
    const inner = parseAppmsg(text, depth + 1);
    if (inner) {
      if (inner.type === 57) {
        if (inner.title) return inner.title;
        return inner.refer?.quoted ? `[引用] ${inner.refer.quoted}` : "[引用]";
      }
      if (inner.type !== null || inner.title || inner.url || inner.summary) {
        return `${appmsgLabel(inner.type)} ${inner.title ?? inner.summary ?? ""}`.trim();
      }
    }
    if (text.startsWith("<")) return null;
  }

  if (referType === 10000) return sysmsg(text);
  if (referType === 10002) return revoke(text);

  const placeholder = mediaPlaceholder(referType);
  if (placeholder && text.startsWith("<")) return placeholder;

  return text || null;
}

export function parseAppmsg(content: string, depth = 0): AppmsgInfo | null {
  if (depth > 4 || !content.includes("<appmsg")) return null;
  const referMatch = /<refermsg>([\s\S]*?)<\/refermsg>/.exec(content);
  const referXml = referMatch?.[1] ?? null;
  // 先剥离 <refermsg> 再提取外层字段，防止 <refermsg><type>/<title> 与外层 <appmsg> 串位
  const outerXml = referMatch ? content.replace(referMatch[0], "") : content;

  const atype = parsePositiveInt(extractXmlText(outerXml, "type"));
  const title = extractXmlText(outerXml, "title");
  const url = extractXmlText(outerXml, "url");
  const desc = extractXmlText(outerXml, "des") ?? extractXmlText(outerXml, "digest");

  let refer: ReferMsgInfo | null = null;
  if (referXml !== null) {
    const rType = parsePositiveInt(extractXmlText(referXml, "type"));
    const svrid = normalizeServerId(extractXmlText(referXml, "svrid"));
    const fromusr = sanitizeUsername(extractXmlText(referXml, "fromusr"));
    const chatusr = sanitizeUsername(extractXmlText(referXml, "chatusr"));
    const displayname = extractXmlText(referXml, "displayname") || null;
    const rawReferContent = extractXmlText(referXml, "content");
    const quoted = parseReferQuoted(rawReferContent, rType, depth);
    refer = {
      type: rType,
      svrid,
      fromusr,
      chatusr,
      displayname,
      quoted,
    };
  }

  return {
    type: atype,
    title: title || null,
    url: url || null,
    summary: desc || null,
    referSender: refer?.displayname ?? null,
    referContent: refer?.quoted ?? null,
    refer,
  };
}

/** 从 source（<msgsource> XML）或消息 XML 中的 <msgsource> 块提取可靠 <atuserlist> */
export function extractAtUserList(sourceXml: string, messageContent = ""): string[] {
  let raw = sourceXml ? extractXmlText(sourceXml, "atuserlist") : null;
  if (!raw && messageContent.includes("<msgsource")) {
    const block = /<msgsource(?:\s[^>]*)?>([\s\S]*?)<\/msgsource>/.exec(messageContent)?.[1];
    if (block) raw = extractXmlText(block, "atuserlist");
  }
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const user = sanitizeUsername(part);
    if (!user || seen.has(user)) continue;
    seen.add(user);
    out.push(user);
  }
  return out;
}

/**
 * 仅在缺失 <atuserlist> 的群聊文本中，识别微信客户端特有的 `@昵称\u2005` 标记。
 * 不会匹配普通邮箱或不含 \u2005 的 `@` 文本；返回的只是展示名，绝不反猜 username。
 */
export function extractTextMentions(text: string): string[] {
  if (!text || !text.includes("@") || !text.includes("\u2005")) return [];
  const re = /@([^\s@\u2005\r\n][^\u2005\r\n]{0,63}?)\u2005/g;
  const seen = new Set<string>();
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const prev = m.index > 0 ? text[m.index - 1]! : "";
    if (prev && /[A-Za-z0-9._%+-]/.test(prev)) continue;
    const name = m[1]!.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/** 人类可读的消息正文 */
export function fmtContent(
  localId: number,
  localType: number,
  content: string,
  isGroup: boolean,
  replyOverride?: { sender: string | null; quoted: string | null },
): string {
  const t = typeCode(localType);
  switch (t) {
    case 3:
      return `[图片] local_id=${localId}`;
    case 34:
      return "[语音]";
    case 43:
      return "[视频]";
    case 47:
      return "[表情]";
    case 50:
      return "[通话]";
    case 10000:
      return sysmsg(content);
    case 10002:
      return revoke(content);
  }
  const text = isGroup ? stripSafeGroupPrefix(content) : content;
  if (t === 49) {
    const a = parseAppmsg(text);
    if (a) return appmsgText(a, localId, replyOverride);
  }
  return text;
}

function appmsgText(
  a: AppmsgInfo,
  localId: number,
  replyOverride?: { sender: string | null; quoted: string | null },
): string {
  const head = `${appmsgLabel(a.type)} ${a.title ?? ""}`.trim();
  const quotedRaw = replyOverride?.quoted ?? a.referContent;
  const referSender = replyOverride?.sender ?? a.referSender;
  if (a.type === 57 && quotedRaw !== null) {
    const quoted = quotedRaw.replace(/\s+/g, " ").slice(0, 200);
    return `${head}\n  ↳ ${referSender ?? "?"}: ${quoted}`;
  }
  if (a.type === 6) return head || `[文件] local_id=${localId}`;
  return head;
}

function sysmsg(xml: string): string {
  const content = extractXmlText(xml, "content");
  if (content && content.length > 0) return `[系统] ${content.slice(0, 50)}`;
  if (!xml.startsWith("<")) return `[系统] ${xml.slice(0, 50)}`;
  return "[系统消息]";
}

function revoke(xml: string): string {
  const content = extractXmlText(xml, "content");
  return content && content.length > 0 ? `[撤回] ${content.slice(0, 30)}` : "[撤回了一条消息]";
}
