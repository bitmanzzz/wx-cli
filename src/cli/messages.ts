import type { Database } from "bun:sqlite";
import type { Ctx } from "../core/ctx.ts";
import { messageShards, resolveChat, tableExists } from "../core/ctx.ts";
import {
  decompressMessage,
  extractAtUserList,
  extractTextMentions,
  fmtContent,
  fmtType,
  normalizeServerId,
  parseAppmsg,
  stripSafeGroupPrefix,
  typeCode,
  typeId,
  type AppmsgInfo,
  type Mention,
  type ReplyTo,
} from "../core/msg.ts";
import { msgTableName } from "../core/names.ts";
import { fmtTime } from "../core/format.ts";

export type { Mention, ReplyTo };

export type Msg = {
  timestamp: number;
  time: string | null;
  sender: string;
  content: string;
  type: string;
  type_id: string;
  type_code: number;
  local_id: number;
  server_id?: string;
  appmsg_type?: number;
  url?: string | null;
  sender_username?: string;
  sender_contact_display?: string;
  sender_group_nickname?: string;
  reply_to?: ReplyTo;
  mentions?: Mention[];
};

export type RawMsgRow = {
  local_id: number;
  server_id?: string | null;
  local_type: number;
  create_time: number;
  real_sender_id: number;
  message_content: Uint8Array | string | null;
  WCDB_CT_message_content: number;
  source?: Uint8Array | string | null;
  WCDB_CT_source?: number | null;
};

export type ListOptions = {
  limit?: number;
  offset?: number;
  since?: number;
  until?: number;
  msgType?: string;
  sender?: string;
};

export const TYPE_FILTER: Record<string, number[]> = {
  text: [1],
  image: [3],
  voice: [34],
  video: [43],
  link: [49],
  file: [49],
  appmsg: [49],
  system: [10000],
};

const colCache = new WeakMap<Database, Map<string, Set<string>>>();

export function tableColumns(db: Database, table: string): Set<string> {
  let byTable = colCache.get(db);
  if (!byTable) {
    byTable = new Map();
    colCache.set(db, byTable);
  }
  let cols = byTable.get(table);
  if (!cols) {
    cols = new Set<string>();
    try {
      for (const r of db.query<{ name: string }, []>(`PRAGMA table_info([${table}])`).all()) {
        if (r.name) cols.add(r.name);
      }
    } catch {}
    byTable.set(table, cols);
  }
  return cols;
}

/** 构造兼容旧表与微信 4.x 全列（含 server_id / source / WCDB_CT_source）的 SELECT 列列表 */
export function msgSelectCols(db: Database, table: string): string {
  const cols = tableColumns(db, table);
  return [
    "local_id",
    cols.has("server_id") ? "CAST(server_id AS TEXT) AS server_id" : "NULL AS server_id",
    "local_type",
    "create_time",
    "real_sender_id",
    "message_content",
    cols.has("WCDB_CT_message_content") ? "WCDB_CT_message_content" : "0 AS WCDB_CT_message_content",
    cols.has("source") ? "source" : "NULL AS source",
    cols.has("WCDB_CT_source") ? "WCDB_CT_source" : "0 AS WCDB_CT_source",
  ].join(", ");
}

export function id2uOf(db: Database): Map<number, string> {
  const out = new Map<number, string>();
  if (!tableExists(db, "Name2Id")) return out;
  try {
    for (const r of db
      .query<{ rowid: number; user_name: string }, []>("SELECT rowid, user_name FROM Name2Id")
      .all()) {
      if (r.user_name) out.set(r.rowid, r.user_name);
    }
  } catch {}
  return out;
}

function resolveUserDisplay(
  ctx: Ctx,
  username: string,
  isGroup: boolean,
  nicks: Map<string, string>,
  fallbackDisplay?: string | null,
): string {
  const contact = ctx.names.remarkOf(username) || ctx.names.nicknameOf(username);
  const nick = isGroup ? nicks.get(username) ?? "" : "";
  return nick || contact || fallbackDisplay || username;
}

function senderOf(
  ctx: Ctx,
  chat: string,
  isGroup: boolean,
  realSenderId: number,
  content: string,
  id2u: Map<number, string>,
  nicks: Map<string, string>,
): { label: string; username?: string; contact?: string; nick?: string } {
  const uname = id2u.get(realSenderId) ?? "";
  let username = uname;
  if (!username && isGroup && content.includes(":\n")) {
    const prefix = content.split(":\n")[0] ?? "";
    if (prefix && !prefix.includes(" ") && !prefix.includes("<")) username = prefix;
  }
  if (!username || username === chat) return { label: "" };
  const contact = ctx.names.contactDisplay(username);
  const nick = nicks.get(username) ?? "";
  return {
    label: isGroup ? nick || contact || username : contact || username,
    username,
    contact,
    nick,
  };
}

export type QuotedLookup = {
  server_id: string;
  local_id: number;
  local_type: number;
  sender_username: string | null;
  sender: string | null;
  quoted: string | null;
};

function rowToQuotedLookup(
  ctx: Ctx,
  chat: string,
  isGroup: boolean,
  row: RawMsgRow,
  id2u: Map<number, string>,
  nicks: Map<string, string>,
): QuotedLookup | null {
  const sid = normalizeServerId(row.server_id);
  if (!sid) return null;
  const content = decompressMessage(row.message_content, row.WCDB_CT_message_content ?? 0);
  const s = senderOf(ctx, chat, isGroup, row.real_sender_id, content, id2u, nicks);
  const t = typeCode(row.local_type);
  let quoted: string | null = null;
  if (t === 49) {
    const appmsg = parseAppmsg(isGroup ? stripSafeGroupPrefix(content) : content);
    if (appmsg?.type === 57 && appmsg.title) {
      quoted = appmsg.title;
    } else {
      quoted = fmtContent(row.local_id, row.local_type, content, isGroup) || null;
    }
  } else {
    quoted = fmtContent(row.local_id, row.local_type, content, isGroup) || null;
  }
  return {
    server_id: sid,
    local_id: row.local_id,
    local_type: row.local_type,
    sender_username: s.username ?? null,
    sender: s.label || null,
    quoted,
  };
}

/** 仅根据可靠 server_id 精确反查同会话被引用原消息（跨分片支持，绝不猜测归属） */
export function lookupQuotedByServerIds(
  ctx: Ctx,
  chat: string,
  isGroup: boolean,
  nicks: Map<string, string>,
  serverIds: Set<string>,
  seedRows?: { row: RawMsgRow; id2u: Map<number, string> }[],
  shards?: Database[],
): Map<string, QuotedLookup> {
  const out = new Map<string, QuotedLookup>();
  if (serverIds.size === 0) return out;

  if (seedRows) {
    for (const { row, id2u } of seedRows) {
      const sid = normalizeServerId(row.server_id);
      if (!sid || !serverIds.has(sid) || out.has(sid)) continue;
      const item = rowToQuotedLookup(ctx, chat, isGroup, row, id2u, nicks);
      if (item) out.set(sid, item);
    }
  }

  const missing = [...serverIds].filter((id) => !out.has(id));
  if (missing.length === 0) return out;

  const table = msgTableName(chat);
  const dbs = shards ?? messageShards(ctx);
  for (const db of dbs) {
    if (missing.every((id) => out.has(id))) break;
    if (!tableExists(db, table)) continue;
    if (!tableColumns(db, table).has("server_id")) continue;
    const stillMissing = missing.filter((id) => !out.has(id));
    if (stillMissing.length === 0) break;
    const id2u = id2uOf(db);
    const selectCols = msgSelectCols(db, table);
    for (let i = 0; i < stillMissing.length; i += 400) {
      const batch = stillMissing.slice(i, i + 400);
      const placeholders = batch.map(() => "?").join(",");
      const rows = db
        .query<RawMsgRow, string[]>(
          `SELECT ${selectCols} FROM [${table}] WHERE CAST(server_id AS TEXT) IN (${placeholders})`,
        )
        .all(...batch);
      for (const r of rows) {
        const sid = normalizeServerId(r.server_id);
        if (!sid || !serverIds.has(sid) || out.has(sid)) continue;
        const item = rowToQuotedLookup(ctx, chat, isGroup, r, id2u, nicks);
        if (item) out.set(sid, item);
      }
    }
  }

  return out;
}

function buildReplyTo(
  ctx: Ctx,
  isGroup: boolean,
  nicks: Map<string, string>,
  appmsg: AppmsgInfo,
  quotedMap?: Map<string, QuotedLookup>,
): ReplyTo | undefined {
  if (appmsg.type !== 57 && !appmsg.refer) return undefined;
  const refer = appmsg.refer;
  const svrid = refer?.svrid ?? null;
  const matched = svrid ? quotedMap?.get(svrid) ?? null : null;

  // 严格只从可靠来源还原 sender_username：精确 svrid 反查 > chatusr > 私聊 fromusr，绝不从名字猜测
  let senderUsername: string | null = null;
  if (matched?.sender_username && !matched.sender_username.endsWith("@chatroom")) {
    senderUsername = matched.sender_username;
  } else if (refer?.chatusr && !refer.chatusr.endsWith("@chatroom")) {
    senderUsername = refer.chatusr;
  } else if (!isGroup && refer?.fromusr && !refer.fromusr.endsWith("@chatroom")) {
    senderUsername = refer.fromusr;
  }

  const sender = senderUsername
    ? resolveUserDisplay(ctx, senderUsername, isGroup, nicks, refer?.displayname ?? matched?.sender)
    : (refer?.displayname ?? matched?.sender ?? null);

  const quoted = refer?.quoted ?? matched?.quoted ?? null;
  const tc = refer?.type ?? (matched ? typeCode(matched.local_type) : null);

  return {
    server_id: svrid,
    local_id: matched ? matched.local_id : null,
    sender,
    sender_username: senderUsername,
    quoted,
    type_code: tc,
    type_id: tc !== null ? typeId(tc) : null,
  };
}

function buildMentions(
  ctx: Ctx,
  isGroup: boolean,
  nicks: Map<string, string>,
  sourceXml: string,
  rawContent: string,
  mentionText: string,
): Mention[] | undefined {
  const atUsers = extractAtUserList(sourceXml, rawContent);
  if (atUsers.length > 0) {
    return atUsers.map((u) => {
      if (u === "notify@all" || u === "announcement@all") {
        return { username: u, display: "所有人", is_all: true };
      }
      return {
        username: u,
        display: resolveUserDisplay(ctx, u, isGroup, nicks),
        is_all: false,
      };
    });
  }

  if (isGroup) {
    const names = extractTextMentions(mentionText);
    if (names.length > 0) {
      return names.map((name) => {
        const isAll = name === "所有人" || name.toLowerCase() === "all";
        return {
          username: null,
          display: isAll ? "所有人" : name,
          is_all: isAll,
        };
      });
    }
  }

  return undefined;
}

export function collectReplyServerIds(rows: RawMsgRow[], isGroup: boolean): Set<string> {
  const out = new Set<string>();
  for (const row of rows) {
    if (typeCode(row.local_type) !== 49) continue;
    const content = decompressMessage(row.message_content, row.WCDB_CT_message_content ?? 0);
    const body = isGroup ? stripSafeGroupPrefix(content) : content;
    const appmsg = parseAppmsg(body);
    if (appmsg?.refer?.svrid) out.add(appmsg.refer.svrid);
  }
  return out;
}

export function rowToMsg(
  ctx: Ctx,
  chat: string,
  isGroup: boolean,
  row: RawMsgRow,
  id2u: Map<number, string>,
  nicks: Map<string, string>,
  quotedMap?: Map<string, QuotedLookup>,
): Msg {
  const content = decompressMessage(row.message_content, row.WCDB_CT_message_content ?? 0);
  const sourceXml = decompressMessage(row.source ?? null, row.WCDB_CT_source ?? 0);
  const s = senderOf(ctx, chat, isGroup, row.real_sender_id, content, id2u, nicks);
  const body = isGroup ? stripSafeGroupPrefix(content) : content;
  const t = typeCode(row.local_type);
  const appmsg = t === 49 ? parseAppmsg(body) : null;
  const replyTo = appmsg ? buildReplyTo(ctx, isGroup, nicks, appmsg, quotedMap) : undefined;
  const text = fmtContent(
    row.local_id,
    row.local_type,
    content,
    isGroup,
    replyTo ? { sender: replyTo.sender, quoted: replyTo.quoted } : undefined,
  );

  // 文本回退提取 @ 时，仅检查当前消息自身的话语（引用消息只看外层 title，绝不把被引用正文里的 @ 算入）
  const mentionText = t === 1 ? body : appmsg?.type === 57 ? (appmsg.title ?? "") : "";
  const mentions = buildMentions(ctx, isGroup, nicks, sourceXml, content, mentionText);
  const serverId = normalizeServerId(row.server_id);

  const msg: Msg = {
    timestamp: row.create_time,
    time: fmtTime(row.create_time),
    sender: s.label,
    content: text,
    type: fmtType(row.local_type),
    type_id: typeId(row.local_type),
    type_code: t,
    local_id: row.local_id,
  };
  if (serverId) msg.server_id = serverId;
  if (appmsg?.type) msg.appmsg_type = appmsg.type;
  if (appmsg?.url) msg.url = appmsg.url;
  if (s.username) {
    msg.sender_username = s.username;
    msg.sender_contact_display = s.contact;
    msg.sender_group_nickname = s.nick;
  }
  if (replyTo) msg.reply_to = replyTo;
  if (mentions && mentions.length > 0) msg.mentions = mentions;
  return msg;
}

export function matchesSender(
  ctx: Ctx,
  sender: {
    label?: string;
    username?: string;
    contact?: string;
    nick?: string;
  },
  senderQuery: string,
): boolean {
  const q = senderQuery.trim();
  if (!q) return true;
  if (sender.username) {
    if (sender.username === q) return true;
    if (ctx.names.nicknameOf(sender.username) === q) return true;
    if (ctx.names.remarkOf(sender.username) === q) return true;
  }
  if (sender.label && sender.label === q) return true;
  if (sender.contact && sender.contact === q) return true;
  if (sender.nick && sender.nick === q) return true;
  return false;
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, "\\$&");
}

function matchesKeywordInRow(
  keywordLower: string,
  localType: number,
  rawContent: string,
  isGroup: boolean,
): boolean {
  if (!keywordLower) return true;
  const t = typeCode(localType);
  if (t === 1) {
    const body = isGroup ? stripSafeGroupPrefix(rawContent) : rawContent;
    return body.toLowerCase().includes(keywordLower);
  }
  if (t === 49) {
    const body = isGroup ? stripSafeGroupPrefix(rawContent) : rawContent;
    const appmsg = parseAppmsg(body);
    if (appmsg) {
      const formatted = fmtContent(0, localType, rawContent, isGroup);
      const haystacks = [
        formatted,
        appmsg.title ?? "",
        appmsg.summary ?? "",
        appmsg.url ?? "",
        appmsg.refer?.quoted ?? "",
        appmsg.refer?.displayname ?? "",
      ];
      return haystacks.some((h) => h.toLowerCase().includes(keywordLower));
    }
    return body.toLowerCase().includes(keywordLower);
  }
  const formatted = fmtContent(0, localType, rawContent, isGroup);
  return formatted.toLowerCase().includes(keywordLower);
}

/** 跨分片拉取某会话的消息（按时间倒序取，最终按时间正序返回） */
export function listMessages(
  ctx: Ctx,
  chatQuery: string,
  opts: ListOptions = {},
): {
  chat: string;
  display: string;
  chat_type: string;
  messages: Msg[];
  total_matched: number;
  limit: number;
  offset: number;
  has_more: boolean;
  truncated: boolean;
  truncation_reason: "limit" | null;
  chat_latest_timestamp: number | null;
  chat_latest_db: string | null;
} {
  const resolved = resolveChat(ctx, chatQuery);
  if (!resolved) throw new Error(`找不到会话: ${chatQuery}`);
  const chat = resolved.username;
  const isGroup = chat.endsWith("@chatroom");
  const nicks = isGroup ? ctx.groupNicknames(chat) : new Map<string, string>();
  const table = msgTableName(chat);
  const limit = Math.max(0, Math.floor(opts.limit ?? 50));
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const senderFilter = opts.sender?.trim() || undefined;

  const wanted = opts.msgType ? (TYPE_FILTER[opts.msgType] ?? []) : [];
  const clauses: string[] = [];
  if (opts.since !== undefined) clauses.push(`create_time >= ${Math.floor(opts.since)}`);
  if (opts.until !== undefined) clauses.push(`create_time <= ${Math.floor(opts.until)}`);
  if (wanted.length > 0) {
    clauses.push(`(local_type & 4294967295) IN (${wanted.join(",")})`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";

  type Candidate = { row: RawMsgRow; id2u: Map<number, string> };
  const shards = messageShards(ctx);
  const allCandidates: Candidate[] = [];
  const seedRows: Candidate[] = [];
  let totalMatched = 0;
  let latestTs = 0;
  let latestDb: string | null = null;

  for (const db of shards) {
    if (!tableExists(db, table)) continue;
    const id2u = id2uOf(db);
    const selectCols = msgSelectCols(db, table);
    const dbRel = db.filename?.split("/").slice(-2).join("/") ?? null;

    if (!senderFilter) {
      const countRow = db
        .query<{ n: number; max_ts: number | null }, []>(
          `SELECT count(*) AS n, max(create_time) AS max_ts FROM [${table}] ${where}`,
        )
        .get();
      totalMatched += countRow?.n ?? 0;
      if ((countRow?.max_ts ?? 0) > latestTs) {
        latestTs = countRow!.max_ts!;
        latestDb = dbRel;
      }
      if (limit + offset > 0) {
        const rows = db
          .query<RawMsgRow, []>(
            `SELECT ${selectCols} FROM [${table}] ${where}
             ORDER BY create_time DESC, local_id DESC LIMIT ${limit + offset}`,
          )
          .all();
        for (const row of rows) {
          allCandidates.push({ row, id2u });
          seedRows.push({ row, id2u });
        }
      }
    } else {
      // 有发言人过滤时不在 SQL 侧先 LIMIT，避免先限量后筛选漏查
      const rows = db
        .query<RawMsgRow, []>(
          `SELECT ${selectCols} FROM [${table}] ${where}
           ORDER BY create_time DESC, local_id DESC`,
        )
        .all();
      for (const row of rows) {
        seedRows.push({ row, id2u });
        const rawContent = decompressMessage(row.message_content, row.WCDB_CT_message_content ?? 0);
        const s = senderOf(ctx, chat, isGroup, row.real_sender_id, rawContent, id2u, nicks);
        if (!matchesSender(ctx, s, senderFilter)) continue;
        allCandidates.push({ row, id2u });
        if (row.create_time > latestTs) {
          latestTs = row.create_time;
          latestDb = dbRel;
        }
      }
    }
  }

  allCandidates.sort(
    (a, b) => b.row.create_time - a.row.create_time || b.row.local_id - a.row.local_id,
  );
  if (senderFilter) totalMatched = allCandidates.length;

  const pageCandidates = allCandidates.slice(offset, offset + limit);
  const replySvrs = collectReplyServerIds(
    pageCandidates.map((c) => c.row),
    isGroup,
  );
  const quotedMap = lookupQuotedByServerIds(ctx, chat, isGroup, nicks, replySvrs, seedRows, shards);

  const page = pageCandidates
    .map(({ row, id2u }) => rowToMsg(ctx, chat, isGroup, row, id2u, nicks, quotedMap))
    .sort((a, b) => a.timestamp - b.timestamp || a.local_id - b.local_id);

  const hasMore = offset + page.length < totalMatched;
  return {
    chat,
    display: resolved.display,
    chat_type: isGroup ? "group" : "private",
    messages: page,
    total_matched: totalMatched,
    limit,
    offset,
    has_more: hasMore,
    truncated: hasMore,
    truncation_reason: hasMore ? "limit" : null,
    chat_latest_timestamp: latestTs || null,
    chat_latest_db: latestDb,
  };
}

export type SearchHit = Msg & { chat: string; chat_display: string };

export type SearchOptions = ListOptions & {
  inChat?: string;
  /** 显式跳过 message_fts.db，直接走分片扫描 */
  noFts?: boolean;
};

export type SearchResult = {
  hits: SearchHit[];
  source: "message_fts" | "shards";
  returned: number;
  total_matched: number;
  limit: number;
  offset: number;
  has_more: boolean;
  truncated: boolean;
  truncation_reason: "limit" | null;
};

function shardTableMap(shards: Database[]): Map<string, Database[]> {
  const map = new Map<string, Database[]>();
  for (const db of shards) {
    for (const { name } of db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%'",
      )
      .all()) {
      const list = map.get(name);
      if (list) list.push(db);
      else map.set(name, [db]);
    }
  }
  return map;
}

type FtsCandidate = {
  c0: string | null;
  c1: number;
  c3: number;
  c4: number;
  c5: number;
  c6: number;
  chat: string;
};

/** 批量回查分片，将 FTS 命中行还原为权威 Msg（含 sender / reply_to / mentions / server_id） */
function hydrateFtsCandidates(
  ctx: Ctx,
  candidates: FtsCandidate[],
  shards: Database[],
  tableMap: Map<string, Database[]>,
  nicksOf: (chat: string) => Map<string, string>,
): SearchHit[] {
  if (candidates.length === 0) return [];

  const byChat = new Map<string, FtsCandidate[]>();
  for (const c of candidates) {
    if (!c.chat) continue;
    const list = byChat.get(c.chat);
    if (list) list.push(c);
    else byChat.set(c.chat, [c]);
  }

  const hydratedByExact = new Map<string, Msg>();
  const hydratedByLocal = new Map<string, Msg | null>();
  const id2uCache = new WeakMap<Database, Map<number, string>>();
  const getId2u = (db: Database) => {
    let m = id2uCache.get(db);
    if (!m) {
      m = id2uOf(db);
      id2uCache.set(db, m);
    }
    return m;
  };

  for (const [chat, list] of byChat) {
    const table = msgTableName(chat);
    const dbs = tableMap.get(table);
    if (!dbs || dbs.length === 0) continue;

    const isGroup = chat.endsWith("@chatroom");
    const nicks = nicksOf(chat);
    const wantedLocalIds = [...new Set(list.map((c) => c.c1).filter((id) => Number.isFinite(id)))];
    if (wantedLocalIds.length === 0) continue;

    const foundRows: { row: RawMsgRow; id2u: Map<number, string> }[] = [];
    for (const db of dbs) {
      if (!tableExists(db, table)) continue;
      const selectCols = msgSelectCols(db, table);
      const id2u = getId2u(db);
      for (let i = 0; i < wantedLocalIds.length; i += 400) {
        const batch = wantedLocalIds.slice(i, i + 400);
        const placeholders = batch.map(() => "?").join(",");
        const rows = db
          .query<RawMsgRow, number[]>(
            `SELECT ${selectCols} FROM [${table}] WHERE local_id IN (${placeholders})`,
          )
          .all(...batch);
        for (const row of rows) foundRows.push({ row, id2u });
      }
    }

    if (foundRows.length === 0) continue;
    const svrs = collectReplyServerIds(
      foundRows.map((x) => x.row),
      isGroup,
    );
    const quotedMap = lookupQuotedByServerIds(ctx, chat, isGroup, nicks, svrs, foundRows, dbs);

    for (const { row, id2u } of foundRows) {
      const msg = rowToMsg(ctx, chat, isGroup, row, id2u, nicks, quotedMap);
      hydratedByExact.set(`${chat}|${row.local_id}|${row.create_time}`, msg);
      const localKey = `${chat}|${row.local_id}`;
      // 同一会话跨分片若出现重复 local_id，不启用模糊 local_id 回退，避免错配
      if (!hydratedByLocal.has(localKey)) hydratedByLocal.set(localKey, msg);
      else hydratedByLocal.set(localKey, null);
    }
  }

  return candidates.map((r) => {
    const chatDisplay = r.chat ? ctx.names.display(r.chat) : "";
    const exact = hydratedByExact.get(`${r.chat}|${r.c1}|${r.c6}`);
    if (exact) return { ...exact, chat: r.chat, chat_display: chatDisplay };
    const uniqueLocal = hydratedByLocal.get(`${r.chat}|${r.c1}`);
    if (uniqueLocal && Math.abs(uniqueLocal.timestamp - r.c6) <= 2) {
      return { ...uniqueLocal, chat: r.chat, chat_display: chatDisplay };
    }
    return {
      timestamp: r.c6,
      time: fmtTime(r.c6),
      sender: "",
      content: r.c0 ?? "",
      type: fmtType(r.c3 ?? 0),
      type_id: typeId(r.c3 ?? 0),
      type_code: typeCode(r.c3 ?? 0),
      local_id: r.c1 ?? 0,
      chat: r.chat,
      chat_display: chatDisplay,
    };
  });
}

/** 关键词搜索：优先 message_fts.db 的 content 表（先过滤后排序分页），未命中时回退逐分片扫描 */
export function searchMessages(
  ctx: Ctx,
  keyword: string,
  opts: SearchOptions = {},
): SearchResult {
  const limit = Math.max(0, Math.floor(opts.limit ?? 100));
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const since = opts.since !== undefined ? Math.floor(opts.since) : undefined;
  const until = opts.until !== undefined ? Math.floor(opts.until) : undefined;
  const wantedTypes = opts.msgType ? (TYPE_FILTER[opts.msgType] ?? []) : [];
  const senderFilter = opts.sender?.trim() || undefined;
  const pattern = `%${escapeLike(keyword)}%`;
  const keywordLower = keyword.toLowerCase();

  // --in 允许传备注名/昵称/username；同名不唯一时直接报错列出候选
  let inChat = opts.inChat?.trim() || undefined;
  if (inChat) {
    const resolved = resolveChat(ctx, inChat);
    if (resolved) inChat = resolved.username;
  }

  const shards = messageShards(ctx);
  const tableMap = shardTableMap(shards);
  const nicksCache = new Map<string, Map<string, string>>();
  const nicksOf = (chat: string) => {
    if (!chat.endsWith("@chatroom")) return new Map<string, string>();
    let m = nicksCache.get(chat);
    if (!m) {
      m = ctx.groupNicknames(chat);
      nicksCache.set(chat, m);
    }
    return m;
  };

  // ── 路径 1：message_fts.db 索引搜索 ──
  const fts = opts.noFts ? null : ctx.db("message/message_fts.db");
  if (fts) {
    const tables = fts
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%_content'",
      )
      .all()
      .map((r) => r.name);

    if (tables.length > 0) {
      const sessionIdToChat = new Map<number, string>();
      const chatToSessionIds = new Map<string, number[]>();
      try {
        for (const r of fts
          .query<{ rowid: number; username: string }, []>("SELECT rowid, username FROM name2id")
          .all()) {
          if (!r.username) continue;
          sessionIdToChat.set(r.rowid, r.username);
          const ids = chatToSessionIds.get(r.username);
          if (ids) ids.push(r.rowid);
          else chatToSessionIds.set(r.username, [r.rowid]);
        }
      } catch {}

      const targetSessionIds = inChat ? (chatToSessionIds.get(inChat) ?? []) : null;
      if (targetSessionIds === null || targetSessionIds.length > 0) {
        const clauses: string[] = ["c0 LIKE ?1 ESCAPE '\\'"];
        const params: (string | number)[] = [pattern];
        if (targetSessionIds !== null) {
          const ph = targetSessionIds.map((id) => {
            params.push(id);
            return `?${params.length}`;
          });
          clauses.push(`c4 IN (${ph.join(",")})`);
        }
        if (since !== undefined) {
          params.push(since);
          clauses.push(`c6 >= ?${params.length}`);
        }
        if (until !== undefined) {
          params.push(until);
          clauses.push(`c6 <= ?${params.length}`);
        }
        if (wantedTypes.length > 0) {
          clauses.push(`(c3 & 4294967295) IN (${wantedTypes.join(",")})`);
        }
        const whereSql = clauses.join(" AND ");

        const dedup = new Map<string, FtsCandidate>();
        for (const t of tables) {
          const rows = fts
            .query<
              { c0: string | null; c1: number; c3: number; c4: number; c5: number; c6: number },
              (string | number)[]
            >(`SELECT c0, c1, c3, c4, c5, c6 FROM [${t}] WHERE ${whereSql} ORDER BY c6 DESC, c1 DESC`)
            .all(...params);
          for (const r of rows) {
            const chat = sessionIdToChat.get(r.c4) ?? "";
            if (inChat && chat !== inChat) continue;
            const key =
              r.c1 && r.c1 > 0
                ? `${chat}|${r.c1}|${r.c6}`
                : `${chat}|0|${r.c6}|${r.c0 ?? ""}`;
            if (!dedup.has(key)) dedup.set(key, { ...r, chat });
          }
        }

        const ftsCandidates = [...dedup.values()].sort(
          (a, b) => b.c6 - a.c6 || b.c1 - a.c1 || a.chat.localeCompare(b.chat),
        );

        if (ftsCandidates.length > 0) {
          if (senderFilter) {
            // 有发言人过滤时，先批量还原全部候选的权威发言人，过滤后再分页，绝不先 LIMIT 后筛选
            const hydrated = hydrateFtsCandidates(ctx, ftsCandidates, shards, tableMap, nicksOf);
            const filtered = hydrated.filter((m) =>
              matchesSender(
                ctx,
                {
                  label: m.sender,
                  username: m.sender_username,
                  contact: m.sender_contact_display,
                  nick: m.sender_group_nickname,
                },
                senderFilter,
              ),
            );
            const totalMatched = filtered.length;
            if (totalMatched > 0) {
              const page = filtered.slice(offset, offset + limit);
              const hasMore = offset + page.length < totalMatched;
              return {
                hits: page,
                source: "message_fts",
                returned: page.length,
                total_matched: totalMatched,
                limit,
                offset,
                has_more: hasMore,
                truncated: hasMore,
                truncation_reason: hasMore ? "limit" : null,
              };
            }
          } else {
            const totalMatched = ftsCandidates.length;
            const pageCandidates = ftsCandidates.slice(offset, offset + limit);
            const page = hydrateFtsCandidates(ctx, pageCandidates, shards, tableMap, nicksOf);
            const hasMore = offset + page.length < totalMatched;
            return {
              hits: page,
              source: "message_fts",
              returned: page.length,
              total_matched: totalMatched,
              limit,
              offset,
              has_more: hasMore,
              truncated: hasMore,
              truncation_reason: hasMore ? "limit" : null,
            };
          }
        }
      }
    }
  }

  // ── 路径 2：普通分片扫描（shards） ──
  type ShardHitCandidate = {
    chat: string;
    isGroup: boolean;
    row: RawMsgRow;
    id2u: Map<number, string>;
  };

  const matchedByKey = new Map<string, ShardHitCandidate>();
  const targetTable = inChat ? msgTableName(inChat) : null;

  for (const db of shards) {
    const id2u = id2uOf(db);
    const tableNames: string[] = targetTable
      ? tableExists(db, targetTable)
        ? [targetTable]
        : []
      : db
          .query<{ name: string }, []>(
            "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%'",
          )
          .all()
          .map((r) => r.name);

    for (const name of tableNames) {
      const chat = inChat ?? ctx.names.usernameOfMd5(name.slice(4)) ?? name;
      if (inChat && name !== targetTable) continue;
      const isGroup = chat.endsWith("@chatroom");
      const cols = tableColumns(db, name);
      const selectCols = msgSelectCols(db, name);

      const clauses: string[] = [
        cols.has("WCDB_CT_message_content")
          ? "(WCDB_CT_message_content = 4 OR message_content LIKE ?1 ESCAPE '\\')"
          : "message_content LIKE ?1 ESCAPE '\\'",
      ];
      const params: (string | number)[] = [pattern];
      if (since !== undefined) {
        params.push(since);
        clauses.push(`create_time >= ?${params.length}`);
      }
      if (until !== undefined) {
        params.push(until);
        clauses.push(`create_time <= ?${params.length}`);
      }
      if (wantedTypes.length > 0) {
        clauses.push(`(local_type & 4294967295) IN (${wantedTypes.join(",")})`);
      }

      const rows = db
        .query<RawMsgRow, (string | number)[]>(
          `SELECT ${selectCols} FROM [${name}]
           WHERE ${clauses.join(" AND ")}
           ORDER BY create_time DESC, local_id DESC`,
        )
        .all(...params);

      if (rows.length === 0) continue;
      const nicks = nicksOf(chat);

      for (const row of rows) {
        const rawContent = decompressMessage(row.message_content, row.WCDB_CT_message_content ?? 0);
        if (!matchesKeywordInRow(keywordLower, row.local_type, rawContent, isGroup)) continue;
        if (senderFilter) {
          const s = senderOf(ctx, chat, isGroup, row.real_sender_id, rawContent, id2u, nicks);
          if (!matchesSender(ctx, s, senderFilter)) continue;
        }
        const key = `${chat}|${row.local_id}|${row.create_time}`;
        if (!matchedByKey.has(key)) {
          matchedByKey.set(key, { chat, isGroup, row, id2u });
        }
      }
    }
  }

  const allMatched = [...matchedByKey.values()].sort(
    (a, b) =>
      b.row.create_time - a.row.create_time ||
      b.row.local_id - a.row.local_id ||
      a.chat.localeCompare(b.chat),
  );
  const totalMatched = allMatched.length;
  const pageCandidates = allMatched.slice(offset, offset + limit);

  // 按会话批量反查本页引用消息的可靠原消息
  const quotedByChat = new Map<string, Map<string, QuotedLookup>>();
  const pageByChat = new Map<string, ShardHitCandidate[]>();
  for (const c of pageCandidates) {
    const list = pageByChat.get(c.chat);
    if (list) list.push(c);
    else pageByChat.set(c.chat, [c]);
  }
  for (const [chat, list] of pageByChat) {
    const isGroup = chat.endsWith("@chatroom");
    const svrs = collectReplyServerIds(
      list.map((c) => c.row),
      isGroup,
    );
    if (svrs.size > 0) {
      quotedByChat.set(
        chat,
        lookupQuotedByServerIds(
          ctx,
          chat,
          isGroup,
          nicksOf(chat),
          svrs,
          list.map((c) => ({ row: c.row, id2u: c.id2u })),
          tableMap.get(msgTableName(chat)) ?? shards,
        ),
      );
    }
  }

  const page: SearchHit[] = pageCandidates.map((c) => {
    const msg = rowToMsg(
      ctx,
      c.chat,
      c.isGroup,
      c.row,
      c.id2u,
      nicksOf(c.chat),
      quotedByChat.get(c.chat),
    );
    return { ...msg, chat: c.chat, chat_display: ctx.names.display(c.chat) };
  });

  const hasMore = offset + page.length < totalMatched;
  return {
    hits: page,
    source: "shards",
    returned: page.length,
    total_matched: totalMatched,
    limit,
    offset,
    has_more: hasMore,
    truncated: hasMore,
    truncation_reason: hasMore ? "limit" : null,
  };
}

export function chatStats(ctx: Ctx, chatQuery: string, since?: number, until?: number) {
  const resolved = resolveChat(ctx, chatQuery);
  if (!resolved) throw new Error(`找不到会话: ${chatQuery}`);
  const chat = resolved.username;
  const isGroup = chat.endsWith("@chatroom");
  const nicks = isGroup ? ctx.groupNicknames(chat) : new Map<string, string>();
  const table = msgTableName(chat);
  const perSender = new Map<string, number>();
  const perType = new Map<string, number>();
  let total = 0;
  let first = 0;
  let last = 0;

  for (const db of messageShards(ctx)) {
    if (!tableExists(db, table)) continue;
    const id2u = id2uOf(db);
    const clauses: string[] = [];
    if (since) clauses.push(`create_time >= ${Math.floor(since)}`);
    if (until) clauses.push(`create_time <= ${Math.floor(until)}`);
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = db
      .query<
        {
          local_id: number;
          local_type: number;
          create_time: number;
          real_sender_id: number;
          message_content: Uint8Array | string | null;
          WCDB_CT_message_content: number;
        },
        []
      >(
        `SELECT local_id, local_type, create_time, real_sender_id,
                message_content, WCDB_CT_message_content
         FROM [${table}] ${where}`,
      )
      .all();
    for (const r of rows) {
      total++;
      if (!first || r.create_time < first) first = r.create_time;
      if (r.create_time > last) last = r.create_time;
      const s = senderOf(
        ctx,
        chat,
        isGroup,
        r.real_sender_id,
        decompressMessage(r.message_content, r.WCDB_CT_message_content ?? 0),
        id2u,
        nicks,
      );
      const key = s.label || "(自己)";
      perSender.set(key, (perSender.get(key) ?? 0) + 1);
      const tid = typeId(r.local_type);
      perType.set(tid, (perType.get(tid) ?? 0) + 1);
    }
  }

  return {
    chat,
    display: resolved.display,
    total,
    first_time: fmtTime(first),
    last_time: fmtTime(last),
    top_senders: [...perSender.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([sender, count]) => ({ sender, count })),
    by_type: Object.fromEntries([...perType.entries()].sort((a, b) => b[1] - a[1])),
  };
}
