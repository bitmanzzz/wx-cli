import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CACHE_DIR } from "../src/util.ts";
import { loadCtx } from "../src/core/ctx.ts";
import {
  decodeXmlEntities,
  extractAtUserList,
  extractTextMentions,
  parseAppmsg,
} from "../src/core/msg.ts";
import { listMessages, searchMessages } from "../src/cli/messages.ts";
import { timeline } from "../src/cli/timeline.ts";
import { pollOnce, readSessions } from "../src/cli/watch.ts";
import { exportChat } from "../src/cli/export.ts";

const ROOT = join(tmpdir(), `wx-structured-search-${process.pid}`);
const CLI_HOME = join(tmpdir(), `wx-cli-home-${process.pid}`);
const ACCOUNT = "structacct";
const DB = join(ROOT, ACCOUNT, "db_storage");

const GROUP_A = "100001@chatroom";
const GROUP_B = "100002@chatroom";
const PRIV_BOB = "wxid_bob";

const ALICE = "wxid_alice";
const BOB = "wxid_bob";
const BOB2 = "wxid_bob2";
const CAROL = "wxid_carol";
const DAVE = "wxid_dave";

const md5 = (s: string) => createHash("md5").update(s).digest("hex");

// 超过 Number.MAX_SAFE_INTEGER (9007199254740991) 的 64 位 server_id，验证字符串精度无损
const SVR_ALICE_1 = "7061676179016869801";
const SVR_BOB_1 = "7061676179016869802";
const SVR_CAROL_REPLY = "7061676179016869803";
const SVR_DAVE_REPLY = "7061676179016869804";
const SVR_ALICE_NESTED = "7061676179016869805";
const SVR_CROSS_SHARD = "7061676179016869806";

function exec(path: string, fn: (db: Database) => void) {
  const db = new Database(path, { readwrite: true, create: true });
  try {
    fn(db);
  } finally {
    db.close();
  }
}

function groupExt(entries: [string, string][]): Uint8Array {
  const field = (no: number, text: string) => {
    const bytes = Buffer.from(text, "utf8");
    return Buffer.concat([Buffer.from([(no << 3) | 2, bytes.length]), bytes]);
  };
  const parts = entries.map(([wxid, nick]) => {
    const chunk = Buffer.concat([field(1, wxid), field(2, nick)]);
    return Buffer.concat([Buffer.from([(1 << 3) | 2, chunk.length]), chunk]);
  });
  return Buffer.concat(parts);
}

beforeAll(() => {
  process.env.WX_FILES_ROOT = ROOT;
  for (const dir of ["session", "contact", "message"]) mkdirSync(join(DB, dir), { recursive: true });

  exec(join(DB, "session/session.db"), (db) => {
    db.run(`CREATE TABLE SessionTable (
      username TEXT, unread_count INTEGER, summary BLOB, last_timestamp INTEGER,
      last_msg_type INTEGER, last_msg_sender TEXT, last_sender_display_name TEXT)`);
    const ins = db.prepare("INSERT INTO SessionTable VALUES (?,?,?,?,?,?,?)");
    ins.run(GROUP_A, 1, `${ALICE}:\n项目群A最新`, 1702000500, 49, ALICE, "小艾");
    ins.run(GROUP_B, 0, `${BOB}:\n项目群B最新`, 1702000400, 1, BOB, "老王");
    ins.run(PRIV_BOB, 0, "私聊消息", 1702000300, 49, BOB, "老王");
  });

  exec(join(DB, "contact/contact.db"), (db) => {
    db.run("CREATE TABLE contact (id INTEGER PRIMARY KEY, username TEXT, nick_name TEXT, remark TEXT, verify_flag INTEGER)");
    db.run("CREATE TABLE chat_room (id INTEGER PRIMARY KEY, username TEXT, ext_buffer BLOB)");
    db.run("CREATE TABLE chatroom_member (room_id INTEGER, member_id INTEGER)");
    const ins = db.prepare("INSERT INTO contact VALUES (?,?,?,?,?)");
    ins.run(1, ALICE, "Alice昵称", "", 0);
    ins.run(2, BOB, "Bob昵称", "老王", 0);
    ins.run(3, CAROL, "小卡", "", 0);
    // 刻意让 Dave 在群 A 与 Alice 拥有相同群名片“小艾”，验证不靠名字猜测归属
    ins.run(4, DAVE, "Dave昵称", "", 0);
    ins.run(5, BOB2, "老王头", "老王头", 0);
    ins.run(6, GROUP_A, "项目群A", "", 0);
    ins.run(7, GROUP_B, "项目群B", "", 0);

    db.run("INSERT INTO chat_room VALUES (10, ?, ?)", [
      GROUP_A,
      Buffer.from(
        groupExt([
          [ALICE, "小艾"],
          [DAVE, "小艾"],
        ]),
      ),
    ]);
    db.run("INSERT INTO chat_room VALUES (11, ?, ?)", [
      GROUP_B,
      Buffer.from(groupExt([[ALICE, "艾工"]])),
    ]);
    db.run("INSERT INTO chatroom_member VALUES (10,1),(10,2),(10,3),(10,4),(10,5),(11,1),(11,2)");
  });

  // ── 分片 0：较早消息（11 月） + 多人交错引用基准消息 ──
  exec(join(DB, "message/message_0.db"), (db) => {
    db.run("CREATE TABLE Name2Id (rowid INTEGER PRIMARY KEY, user_name TEXT)");
    db.run("INSERT INTO Name2Id VALUES (1,?),(2,?),(3,?),(4,?),(5,?)", [
      ALICE,
      BOB,
      CAROL,
      DAVE,
      BOB2,
    ]);

    const tA = `Msg_${md5(GROUP_A)}`;
    db.run(`CREATE TABLE [${tA}] (
      local_id INTEGER, server_id INTEGER, local_type INTEGER, create_time INTEGER,
      real_sender_id INTEGER, message_content BLOB, WCDB_CT_message_content INTEGER,
      source BLOB, WCDB_CT_source INTEGER)`);
    const insA = db.prepare(`INSERT INTO [${tA}] VALUES (?,?,?,?,?,?,?,?,?)`);

    // 10: Alice 发原始方案消息
    insA.run(10, BigInt(SVR_ALICE_1), 1, 1700001000, 1, `${ALICE}:\n方案A明天评审`, 0, null, 0);
    // 11: Bob 插话不同话题（紧挨 Alice，验证相邻不等于对话）
    insA.run(11, BigInt(SVR_BOB_1), 1, 1700001010, 2, `${BOB}:\n中午吃什么？`, 0, null, 0);
    // 12: Carol 跨过 Bob 引用 Alice（含 <atuserlist> 带 CDATA、逗号、重复、脏项）
    insA.run(
      12,
      BigInt(SVR_CAROL_REPLY),
      49,
      1700001020,
      3,
      `${CAROL}:\n<msg><appmsg><refermsg><type>1</type><svrid>${SVR_ALICE_1}</svrid><fromusr>${GROUP_A}</fromusr><chatusr>${ALICE}</chatusr><displayname>旧艾名</displayname><content>${ALICE}:\n方案A明天评审</content></refermsg><title>@小艾\u2005收到，我先看文档</title><type>57</type></appmsg></msg>`,
      0,
      `<msgsource><atuserlist><![CDATA[,${ALICE}, , <bad>, ${ALICE}, notify@all,]]></atuserlist></msgsource>`,
      0,
    );
    // 13: Dave 引用 Bob，回复“楼下牛肉面”，缺失 chatusr 且 fromusr 是群 ID，靠 svrid 精确还原 Bob
    insA.run(
      13,
      BigInt(SVR_DAVE_REPLY),
      49,
      1700001030,
      4,
      `${DAVE}:\n<msg><appmsg><title>楼下牛肉面</title><type>57</type><refermsg><type>1</type><svrid>${SVR_BOB_1}</svrid><fromusr>${GROUP_A}</fromusr><displayname>Bob昵称</displayname><content></content></refermsg></appmsg></msg>`,
      0,
      null,
      0,
    );
    // 14: Alice 嵌套引用 Carol 的引用消息（type=49），且 source 为 zstd 压缩
    const compressedSource = Bun.zstdCompressSync(
      Buffer.from(`<msgsource><atuserlist>${CAROL},${BOB}</atuserlist></msgsource>`, "utf8"),
    );
    insA.run(
      14,
      BigInt(SVR_ALICE_NESTED),
      49,
      1700001040,
      1,
      `${ALICE}:\n<msg><appmsg><title>好的辛苦啦</title><type>57</type><refermsg><type>49</type><svrid>${SVR_CAROL_REPLY}</svrid><fromusr>${GROUP_A}</fromusr><chatusr>${CAROL}</chatusr><displayname>小卡</displayname><content>&lt;msg&gt;&lt;appmsg&gt;&lt;title&gt;@小艾\u2005收到，我先看文档&lt;/title&gt;&lt;type&gt;57&lt;/type&gt;&lt;refermsg&gt;&lt;type&gt;1&lt;/type&gt;&lt;content&gt;方案A明天评审&lt;/content&gt;&lt;/refermsg&gt;&lt;/appmsg&gt;&lt;/msg&gt;</content></refermsg></appmsg></msg>`,
      0,
      compressedSource,
      4,
    );
    // 15: 缺失 chatusr 且 svrid 在库中不存在，displayname="小艾"（群内有 Alice 和 Dave 两人同名）→ 不得猜测 username
    insA.run(
      15,
      7061676179016869815n,
      49,
      1700001050,
      2,
      `${BOB}:\n<msg><appmsg><title>同意</title><type>57</type><refermsg><type>1</type><svrid>999999999999999999</svrid><fromusr>${GROUP_A}</fromusr><displayname>小艾</displayname><content>某条已清理的旧消息</content></refermsg></appmsg></msg>`,
      0,
      null,
      0,
    );
    // 16: 异常/缺失字段：非法 svrid、缺 displayname、缺 content，且正文含无 atuserlist 的文本 @小艾\u2005 + 邮箱防误判
    insA.run(
      16,
      7061676179016869816n,
      49,
      1700001060,
      3,
      `${CAROL}:\n<msg><appmsg><title>@小艾\u2005请发邮件到 dev@example.com\u2005 并 @所有人\u2005知悉</title><type>57</type><refermsg><svrid>bad_svrid</svrid><fromusr>${GROUP_A}</fromusr></refermsg></appmsg></msg>`,
      0,
      null,
      0,
    );
    // 17: 引用图片消息（refermsg.type=3 且 content 是原始 img XML），不吐裸 XML
    insA.run(
      17,
      7061676179016869817n,
      49,
      1700001070,
      1,
      `${ALICE}:\n<msg><appmsg><title>这张图清晰</title><type>57</type><refermsg><type>3</type><svrid>0</svrid><chatusr>${BOB}</chatusr><displayname>老王</displayname><content>&lt;msg&gt;&lt;img length="1234"/&gt;&lt;/msg&gt;</content></refermsg></appmsg></msg>`,
      0,
      null,
      0,
    );
    // 18-19: 11 月复盘消息（较早） + 50%_折扣 特殊通配符消息
    insA.run(18, 10018, 1, 1700002000, 1, `${ALICE}:\n跨群复盘-A-11月-1`, 0, null, 0);
    insA.run(19, 10019, 1, 1700002100, 2, `${BOB}:\n跨群复盘-A-11月-2`, 0, null, 0);
    insA.run(20, 10020, 1, 1700002200, 5, `${BOB2}:\n老王头进度汇报`, 0, null, 0);
    insA.run(21, 10021, 1, 1700002300, 1, `${ALICE}:\n折扣是50%_ok`, 0, null, 0);
    insA.run(22, 10022, 1, 1700002400, 1, `${ALICE}:\n折扣是50Xok`, 0, null, 0);

    // 群 B 在分片 0 的较早记录（11 月）
    const tB = `Msg_${md5(GROUP_B)}`;
    db.run(`CREATE TABLE [${tB}] (
      local_id INTEGER, server_id INTEGER, local_type INTEGER, create_time INTEGER,
      real_sender_id INTEGER, message_content BLOB, WCDB_CT_message_content INTEGER)`);
    const insB = db.prepare(`INSERT INTO [${tB}] VALUES (?,?,?,?,?,?,?)`);
    insB.run(1, 20001, 1, 1700002050, 1, `${ALICE}:\n跨群复盘-B-11月-1`, 0);
    // zstd 压缩消息（不在 FTS 中）
    const zstdBody = Bun.zstdCompressSync(Buffer.from(`${ALICE}:\n压缩机密方案-仅分片`, "utf8"));
    insB.run(2, 20002, 1, 1700002500, 1, zstdBody, 4);

    // 私聊引用（测试 !isGroup 时 fromusr 可作可靠 sender_username）
    const tP = `Msg_${md5(PRIV_BOB)}`;
    db.run(`CREATE TABLE [${tP}] (
      local_id INTEGER, server_id INTEGER, local_type INTEGER, create_time INTEGER,
      real_sender_id INTEGER, message_content BLOB, WCDB_CT_message_content INTEGER)`);
    db.run(`INSERT INTO [${tP}] VALUES (?,?,?,?,?,?,?)`, [
      1,
      30001,
      1,
      1700003000,
      2,
      "明天十点见",
      0,
    ]);
    db.run(`INSERT INTO [${tP}] VALUES (?,?,?,?,?,?,?)`, [
      2,
      30002,
      49,
      1700003010,
      1,
      `<msg><appmsg><title>没问题 @小艾\u2005</title><type>57</type><refermsg><type>1</type><svrid>30001</svrid><fromusr>${BOB}</fromusr><displayname>Bob昵称</displayname><content>明天十点见</content></refermsg></appmsg></msg>`,
      0,
    ]);
  });

  // ── 分片 1：较新消息（12 月） + 跨分片引用 ──
  exec(join(DB, "message/message_1.db"), (db) => {
    db.run("CREATE TABLE Name2Id (rowid INTEGER PRIMARY KEY, user_name TEXT)");
    db.run("INSERT INTO Name2Id VALUES (1,?),(2,?)", [ALICE, BOB]);

    const tA = `Msg_${md5(GROUP_A)}`;
    db.run(`CREATE TABLE [${tA}] (
      local_id INTEGER, server_id INTEGER, local_type INTEGER, create_time INTEGER,
      real_sender_id INTEGER, message_content BLOB, WCDB_CT_message_content INTEGER,
      source BLOB, WCDB_CT_source INTEGER)`);
    const insA = db.prepare(`INSERT INTO [${tA}] VALUES (?,?,?,?,?,?,?,?,?)`);

    // 101: 跨分片引用分片 0 的 SVR_ALICE_1
    insA.run(
      101,
      BigInt(SVR_CROSS_SHARD),
      49,
      1702000100,
      2,
      `${BOB}:\n<msg><appmsg><title>跨分片再确认一下</title><type>57</type><refermsg><type>1</type><svrid>${SVR_ALICE_1}</svrid><fromusr>${GROUP_A}</fromusr><displayname>旧艾名</displayname><content>方案A明天评审</content></refermsg></appmsg></msg>`,
      0,
      null,
      0,
    );
    // 102..105: 12 月较新的 4 条复盘消息（若先 LIMIT 后过滤会掩盖 11 月记录）
    for (let i = 0; i < 4; i++) {
      insA.run(102 + i, 10102 + i, 1, 1702000200 + i * 10, 2, `${BOB}:\n跨群复盘-A-12月-${i + 1}`, 0, null, 0);
    }

    // 106..113: 用于发言人筛选（Alice 较早 4 条，Bob 较新 4 条，都在群 A，且进入 FTS）
    for (let i = 0; i < 4; i++) {
      insA.run(200 + i, 20200 + i, 1, 1701000100 + i * 10, 1, `${ALICE}:\n季度进度-Alice-${i + 1}`, 0, null, 0);
    }
    for (let i = 0; i < 4; i++) {
      insA.run(210 + i, 20210 + i, 1, 1701000500 + i * 10, 2, `${BOB}:\n季度进度-Bob-${i + 1}`, 0, null, 0);
    }

    // 群 B 在分片 1 的较新消息
    const tB = `Msg_${md5(GROUP_B)}`;
    db.run(`CREATE TABLE [${tB}] (
      local_id INTEGER, server_id INTEGER, local_type INTEGER, create_time INTEGER,
      real_sender_id INTEGER, message_content BLOB, WCDB_CT_message_content INTEGER)`);
    const insB = db.prepare(`INSERT INTO [${tB}] VALUES (?,?,?,?,?,?,?)`);
    for (let i = 0; i < 5; i++) {
      insB.run(300 + i, 30300 + i, 1, 1701500100 + i * 10, 1, `${ALICE}:\n立项审批-群B-${i + 1}`, 0);
    }
    insB.run(310, 30310, 1, 1702000300, 2, `${BOB}:\n跨群复盘-B-12月-1`, 0);
  });

  // ── message_fts.db：模拟两张 FTS 分表 + 群 A 排前占满 LIMIT 的场景 ──
  exec(join(DB, "message/message_fts.db"), (db) => {
    db.run("CREATE TABLE name2id (rowid INTEGER PRIMARY KEY, username TEXT)");
    db.run("INSERT INTO name2id VALUES (1,?),(2,?)", [GROUP_A, GROUP_B]);
    db.run(
      "CREATE TABLE message_fts_v4_0_content (c0 TEXT, c1 INTEGER, c2 INTEGER, c3 INTEGER, c4 INTEGER, c5 INTEGER, c6 INTEGER)",
    );
    db.run(
      "CREATE TABLE message_fts_v4_1_content (c0 TEXT, c1 INTEGER, c2 INTEGER, c3 INTEGER, c4 INTEGER, c5 INTEGER, c6 INTEGER)",
    );
    const ins0 = db.prepare("INSERT INTO message_fts_v4_0_content VALUES (?,?,?,?,?,?,?)");
    const ins1 = db.prepare("INSERT INTO message_fts_v4_1_content VALUES (?,?,?,?,?,?,?)");

    // 群 A 10 条“立项审批”（插在前面），群 B 5 条“立项审批”（分散在两张表且时间戳较新）
    for (let i = 0; i < 10; i++) {
      ins0.run(`立项审批-群A-${i + 1}`, 500 + i, 1, 1, 1, 1, 1701400000 + i * 10);
    }
    for (let i = 0; i < 3; i++) {
      ins0.run(`立项审批-群B-${i + 1}`, 300 + i, 1, 1, 2, 1, 1701500100 + i * 10);
    }
    for (let i = 3; i < 5; i++) {
      ins1.run(`立项审批-群B-${i + 1}`, 300 + i, 1, 1, 2, 1, 1701500100 + i * 10);
    }
    // 故意在第二张表放一条重复索引（验证去重不虚增 total_matched）
    ins1.run(`立项审批-群B-1`, 300, 1, 1, 2, 1, 1701500100);

    // 跨群时间过滤（11 月 3 条 + 12 月 5 条，都在 FTS 里）
    ins0.run("跨群复盘-A-11月-1", 18, 1, 1, 1, 1, 1700002000);
    ins0.run("跨群复盘-B-11月-1", 1, 1, 1, 2, 1, 1700002050);
    ins0.run("跨群复盘-A-11月-2", 19, 1, 1, 1, 2, 1700002100);
    for (let i = 0; i < 4; i++) {
      ins1.run(`跨群复盘-A-12月-${i + 1}`, 102 + i, 1, 1, 1, 2, 1702000200 + i * 10);
    }
    ins1.run("跨群复盘-B-12月-1", 310, 1, 1, 2, 2, 1702000300);

    // 发言人过滤（季度进度：Alice 较早 4 条，Bob 较新 4 条，均关联分片 1 的真实消息）
    for (let i = 0; i < 4; i++) {
      ins0.run(`季度进度-Alice-${i + 1}`, 200 + i, 1, 1, 1, 1, 1701000100 + i * 10);
    }
    for (let i = 0; i < 4; i++) {
      ins1.run(`季度进度-Bob-${i + 1}`, 210 + i, 1, 1, 1, 2, 1701000500 + i * 10);
    }

    // FTS 中放入一条关联到引用消息 12 的记录，验证 FTS 搜索也能还原 reply_to 和 mentions
    ins0.run("收到，我先看文档", 12, 1, 49, 1, 3, 1700001020);
  });
});

afterAll(() => {
  try {
    rmSync(ROOT, { recursive: true, force: true });
    rmSync(CLI_HOME, { recursive: true, force: true });
    rmSync(join(CACHE_DIR, ACCOUNT), { recursive: true, force: true });
  } catch {}
  delete process.env.WX_FILES_ROOT;
});

describe("消息解析单元边界", () => {
  test("decodeXmlEntities 单遍解码不二次展开", () => {
    expect(decodeXmlEntities("&lt;msg&gt;&amp;lt;a&amp;gt; &#x4e2d;&#25991;")).toBe(
      "<msg>&lt;a&gt; 中文",
    );
  });

  test("extractAtUserList 剥离 CDATA、去重、过滤脏数据", () => {
    const xml = `<msgsource><atuserlist><![CDATA[,wxid_a, wxid_b , , <script>, wxid_a, notify@all,]]></atuserlist></msgsource>`;
    expect(extractAtUserList(xml)).toEqual(["wxid_a", "wxid_b", "notify@all"]);
  });

  test("extractTextMentions 仅识别微信 \\u2005 提及且不误判邮箱", () => {
    expect(extractTextMentions("@小艾\u2005请发给 a@b.com\u2005 和 @Alice Smith\u2005")).toEqual([
      "小艾",
      "Alice Smith",
    ]);
    expect(extractTextMentions("普通文本 @张三 没有四分之一空格")).toEqual([]);
  });

  test("parseAppmsg 在 <refermsg> 位于 <type> 之前时不串位", () => {
    const xml = `<msg><appmsg><refermsg><type>1</type><svrid>123456</svrid><content>原话</content></refermsg><title>回复</title><type>57</type></appmsg></msg>`;
    const parsed = parseAppmsg(xml)!;
    expect(parsed.type).toBe(57);
    expect(parsed.title).toBe("回复");
    expect(parsed.refer?.type).toBe(1);
    expect(parsed.refer?.svrid).toBe("123456");
    expect(parsed.refer?.quoted).toBe("原话");
  });
});

describe("结构化 reply_to 与 mentions（合成群聊）", () => {
  test("多人交错引用、跨分片反查、嵌套引用与 64 位 server_id 精确还原", () => {
    const ctx = loadCtx(ACCOUNT);
    try {
      const data = listMessages(ctx, "项目群A", { limit: 50 });
      const byId = new Map(data.messages.map((m) => [m.local_id, m]));

      // 普通消息无 reply_to / mentions，带精确 64 位 server_id
      const m10 = byId.get(10)!;
      expect(m10.server_id).toBe(SVR_ALICE_1);
      expect(m10.reply_to).toBeUndefined();
      expect(m10.mentions).toBeUndefined();

      // Carol 跨过 Bob 引用 Alice + atuserlist (Alice + notify@all)
      const m12 = byId.get(12)!;
      expect(m12.sender).toBe("小卡");
      expect(m12.content).toContain("[引用] @小艾\u2005收到，我先看文档");
      expect(m12.content).toContain("↳ 小艾: 方案A明天评审");
      expect(m12.reply_to).toEqual({
        server_id: SVR_ALICE_1,
        local_id: 10,
        sender: "小艾",
        sender_username: ALICE,
        quoted: "方案A明天评审",
        type_code: 1,
        type_id: "text",
      });
      expect(m12.mentions).toEqual([
        { username: ALICE, display: "小艾", is_all: false },
        { username: "notify@all", display: "所有人", is_all: true },
      ]);

      // Dave 引用 Bob：缺 chatusr 且 fromusr 是群 ID、refermsg.content 为空 → 仅靠 svrid 精确补全 Bob 与原话
      const m13 = byId.get(13)!;
      expect(m13.reply_to).toEqual({
        server_id: SVR_BOB_1,
        local_id: 11,
        sender: "老王",
        sender_username: BOB,
        quoted: "中午吃什么？",
        type_code: 1,
        type_id: "text",
      });

      // Alice 嵌套引用 Carol 的引用消息 + zstd 压缩的 source
      const m14 = byId.get(14)!;
      expect(m14.reply_to).toEqual({
        server_id: SVR_CAROL_REPLY,
        local_id: 12,
        sender: "小卡",
        sender_username: CAROL,
        quoted: "@小艾\u2005收到，我先看文档",
        type_code: 49,
        type_id: "appmsg",
      });
      expect(m14.content).not.toContain("&lt;msg&gt;");
      expect(m14.content).toContain("↳ 小卡: @小艾 收到，我先看文档");
      expect(m14.mentions).toEqual([
        { username: CAROL, display: "小卡", is_all: false },
        { username: BOB, display: "老王", is_all: false },
      ]);

      // 分片 1 的消息 101 跨分片引用分片 0 的消息 10
      const m101 = byId.get(101)!;
      expect(m101.reply_to).toEqual({
        server_id: SVR_ALICE_1,
        local_id: 10,
        sender: "小艾",
        sender_username: ALICE,
        quoted: "方案A明天评审",
        type_code: 1,
        type_id: "text",
      });
    } finally {
      ctx.close();
    }
  });

  test("同名不猜测归属、缺失/异常字段安全降级、文本 @ 仅提取展示名", () => {
    const ctx = loadCtx(ACCOUNT);
    try {
      const data = listMessages(ctx, "项目群A", { limit: 50 });
      const byId = new Map(data.messages.map((m) => [m.local_id, m]));

      // 15: 群里有 Alice 与 Dave 两个“小艾”，缺 chatusr 且 svrid 未命中 → 绝不猜测 username 和 local_id
      const m15 = byId.get(15)!;
      expect(m15.reply_to).toEqual({
        server_id: "999999999999999999",
        local_id: null,
        sender: "小艾",
        sender_username: null,
        quoted: "某条已清理的旧消息",
        type_code: 1,
        type_id: "text",
      });

      // 16: 非法 svrid + 缺字段 → 全为 null；无 atuserlist 时文本 @ 提取 display 且 username 严格为 null，不误判邮箱
      const m16 = byId.get(16)!;
      expect(m16.reply_to).toEqual({
        server_id: null,
        local_id: null,
        sender: null,
        sender_username: null,
        quoted: null,
        type_code: null,
        type_id: null,
      });
      expect(m16.mentions).toEqual([
        { username: null, display: "小艾", is_all: false },
        { username: null, display: "所有人", is_all: true },
      ]);

      // 17: 引用图片消息（svrid=0 视为无效），quoted 为 [图片] 而非裸 XML
      const m17 = byId.get(17)!;
      expect(m17.reply_to).toEqual({
        server_id: null,
        local_id: null,
        sender: "老王",
        sender_username: BOB,
        quoted: "[图片]",
        type_code: 3,
        type_id: "image",
      });

      // 私聊引用：fromusr 可作为可靠 sender_username，且私聊不从正文误提 @
      const priv = listMessages(ctx, PRIV_BOB, { limit: 10 });
      const p2 = priv.messages.find((m) => m.local_id === 2)!;
      expect(p2.reply_to).toEqual({
        server_id: "30001",
        local_id: 1,
        sender: "老王",
        sender_username: BOB,
        quoted: "明天十点见",
        type_code: 1,
        type_id: "text",
      });
      expect(p2.mentions).toBeUndefined();
    } finally {
      ctx.close();
    }
  });

  test("timeline / watch / export 均保留结构化 reply_to 与 mentions", () => {
    const ctx = loadCtx(ACCOUNT);
    try {
      const tl = timeline(ctx, { limit: 50 });
      const tl12 = tl.messages.find((m) => m.chat === GROUP_A && m.local_id === 12)!;
      expect(tl12.reply_to?.local_id).toBe(10);
      expect(tl12.mentions?.length).toBe(2);

      const state = new Map(
        [...readSessions(ctx)].map(([k, v]) => [k, { last: 1700001015, unread: v.unread }]),
      );
      const polled = pollOnce(ctx, state, { limit: 50 });
      const w12 = polled.rows.find((m) => m.chat === GROUP_A && m.local_id === 12)!;
      expect(w12.reply_to?.sender_username).toBe(ALICE);
      expect(w12.mentions?.[0]?.username).toBe(ALICE);

      const exported = exportChat(ctx, "项目群A", { format: "json", limit: 50 });
      const parsed = JSON.parse(exported.content!);
      const e14 = parsed.messages.find((m: { local_id: number }) => m.local_id === 14);
      expect(e14.reply_to.quoted).toBe("@小艾\u2005收到，我先看文档");
      expect(e14.mentions).toHaveLength(2);
    } finally {
      ctx.close();
    }
  });
});

describe("普通及索引搜索防漏查、分页、发言人与截断边界", () => {
  test("FTS 限定群聊（--in）不再因先 LIMIT 后筛选而漏查，且跨分表去重", () => {
    const ctx = loadCtx(ACCOUNT);
    try {
      // 群 A 有 10 条插在 FTS 前面，群 B 有 5 条（含 1 条跨表重复索引）
      const r = searchMessages(ctx, "立项审批", { inChat: "项目群B", limit: 3 });
      expect(r.source).toBe("message_fts");
      expect(r.returned).toBe(3);
      expect(r.total_matched).toBe(5);
      expect(r.has_more).toBe(true);
      expect(r.truncated).toBe(true);
      expect(r.truncation_reason).toBe("limit");
      expect(r.hits.every((h) => h.chat === GROUP_B)).toBe(true);
      // 确认按时间倒序返回最新 3 条（304, 303, 302）并还原了群 B 的群昵称“艾工”
      expect(r.hits.map((h) => h.local_id)).toEqual([304, 303, 302]);
      expect(r.hits[0]!.sender).toBe("艾工");
      expect(r.hits[0]!.sender_username).toBe(ALICE);
    } finally {
      ctx.close();
    }
  });

  test("跨群时间过滤（FTS 与普通分片双路径）不因较新消息占满 LIMIT 而漏查", () => {
    const ctx = loadCtx(ACCOUNT);
    try {
      // 11 月共 3 条（群 A 2 条 + 群 B 1 条），12 月共 5 条
      for (const noFts of [false, true]) {
        const res = searchMessages(ctx, "跨群复盘", {
          until: 1700005000,
          limit: 2,
          noFts,
        });
        expect(res.source).toBe(noFts ? "shards" : "message_fts");
        expect(res.total_matched).toBe(3);
        expect(res.returned).toBe(2);
        expect(res.has_more).toBe(true);
        expect(res.truncated).toBe(true);
        expect(res.truncation_reason).toBe("limit");
        // 按时间倒序：1700002100(A-19), 1700002050(B-1)
        expect(res.hits.map((h) => `${h.chat}:${h.local_id}`)).toEqual([
          `${GROUP_A}:19`,
          `${GROUP_B}:1`,
        ]);

        // 第二页（剩余 1 条，未截断）
        const p2 = searchMessages(ctx, "跨群复盘", {
          until: 1700005000,
          limit: 2,
          offset: 2,
          noFts,
        });
        expect(p2.total_matched).toBe(3);
        expect(p2.returned).toBe(1);
        expect(p2.has_more).toBe(false);
        expect(p2.truncated).toBe(false);
        expect(p2.truncation_reason).toBeNull();
        expect(p2.hits.map((h) => `${h.chat}:${h.local_id}`)).toEqual([`${GROUP_A}:18`]);
      }
    } finally {
      ctx.close();
    }
  });

  test("发言人筛选（FTS 与普通分片双路径）不漏查、支持 wxid/昵称/备注/群名片且不误匹配子串", () => {
    const ctx = loadCtx(ACCOUNT);
    try {
      // 季度进度：Bob 较新 4 条，Alice 较早 4 条
      for (const noFts of [false, true]) {
        for (const senderQuery of [ALICE, "Alice昵称", "小艾"]) {
          const r = searchMessages(ctx, "季度进度", {
            inChat: "项目群A",
            sender: senderQuery,
            limit: 2,
            noFts,
          });
          expect(r.source).toBe(noFts ? "shards" : "message_fts");
          expect(r.total_matched).toBe(4);
          expect(r.returned).toBe(2);
          expect(r.has_more).toBe(true);
          expect(r.truncated).toBe(true);
          expect(r.hits.every((h) => h.sender_username === ALICE)).toBe(true);
          expect(r.hits.map((h) => h.local_id)).toEqual([203, 202]);
        }
      }

      // 精确匹配：老王 不应误命中 老王头
      const bobOnly = searchMessages(ctx, "进度", { inChat: "项目群A", sender: "老王", noFts: true });
      expect(bobOnly.hits.every((h) => h.sender_username === BOB)).toBe(true);
      expect(bobOnly.hits.some((h) => h.sender_username === BOB2)).toBe(false);

      // history 同样支持 --sender 且不漏查
      const h = listMessages(ctx, "项目群A", { sender: "老王", limit: 2 });
      expect(h.messages.every((m) => m.sender_username === BOB)).toBe(true);
      expect(h.total_matched).toBeGreaterThan(2);
      expect(h.truncated).toBe(true);
    } finally {
      ctx.close();
    }
  });

  test("超限、恰好满页、尾页满页与翻页越界边界（FTS 越界不错误回退 shards）", () => {
    const ctx = loadCtx(ACCOUNT);
    try {
      for (const noFts of [false, true]) {
        const expectedSource = noFts ? "shards" : "message_fts";

        // 共 4 条匹配：恰好满页（limit=4, offset=0）→ 不截断
        const exact = searchMessages(ctx, "季度进度", {
          inChat: "项目群A",
          sender: ALICE,
          limit: 4,
          offset: 0,
          noFts,
        });
        expect(exact.source).toBe(expectedSource);
        expect(exact.returned).toBe(4);
        expect(exact.total_matched).toBe(4);
        expect(exact.has_more).toBe(false);
        expect(exact.truncated).toBe(false);
        expect(exact.truncation_reason).toBeNull();

        // 超限 1 条（limit=3, offset=0）→ 截断
        const over = searchMessages(ctx, "季度进度", {
          inChat: "项目群A",
          sender: ALICE,
          limit: 3,
          offset: 0,
          noFts,
        });
        expect(over.returned).toBe(3);
        expect(over.total_matched).toBe(4);
        expect(over.has_more).toBe(true);
        expect(over.truncated).toBe(true);
        expect(over.truncation_reason).toBe("limit");

        // 尾页恰好满页（limit=2, offset=2）→ 不截断
        const tailExact = searchMessages(ctx, "季度进度", {
          inChat: "项目群A",
          sender: ALICE,
          limit: 2,
          offset: 2,
          noFts,
        });
        expect(tailExact.returned).toBe(2);
        expect(tailExact.total_matched).toBe(4);
        expect(tailExact.has_more).toBe(false);
        expect(tailExact.truncated).toBe(false);

        // offset 到达末尾越界（limit=2, offset=4）→ 0 条但 total_matched=4，且 FTS 不回退 shards
        const past = searchMessages(ctx, "季度进度", {
          inChat: "项目群A",
          sender: ALICE,
          limit: 2,
          offset: 4,
          noFts,
        });
        expect(past.source).toBe(expectedSource);
        expect(past.returned).toBe(0);
        expect(past.total_matched).toBe(4);
        expect(past.has_more).toBe(false);
        expect(past.truncated).toBe(false);

        // limit=0 边界 → returned=0, has_more=true, truncated=true
        const zeroLimit = searchMessages(ctx, "季度进度", {
          inChat: "项目群A",
          sender: ALICE,
          limit: 0,
          offset: 0,
          noFts,
        });
        expect(zeroLimit.returned).toBe(0);
        expect(zeroLimit.total_matched).toBe(4);
        expect(zeroLimit.has_more).toBe(true);
        expect(zeroLimit.truncated).toBe(true);
      }
    } finally {
      ctx.close();
    }
  });

  test("普通分片搜索不漏 zstd 压缩消息、转义 LIKE 通配符、不误命中 wxid 群前缀", () => {
    const ctx = loadCtx(ACCOUNT);
    try {
      // zstd 压缩消息不在 FTS 中，自动回退 shards 并成功解压命中
      const zstdRes = searchMessages(ctx, "压缩机密方案", { inChat: "项目群B" });
      expect(zstdRes.source).toBe("shards");
      expect(zstdRes.total_matched).toBe(1);
      expect(zstdRes.hits[0]!.content).toBe("压缩机密方案-仅分片");
      expect(zstdRes.hits[0]!.sender).toBe("艾工");

      // LIKE 通配符 % 和 _ 按字面匹配，50%_ok 不应命中 50Xok
      const wild = searchMessages(ctx, "50%_ok", { inChat: "项目群A", noFts: true });
      expect(wild.total_matched).toBe(1);
      expect(wild.hits[0]!.local_id).toBe(21);

      // 搜 wxid_alice 不应误命中正文不含 wxid_alice 的普通群消息（前缀已剥离）
      const prefixTrap = searchMessages(ctx, ALICE, { inChat: "项目群A", noFts: true });
      expect(prefixTrap.total_matched).toBe(0);

      // FTS 命中引用消息时，同样完整还原 reply_to 与 mentions
      const ftsReply = searchMessages(ctx, "我先看文档", { inChat: "项目群A" });
      expect(ftsReply.source).toBe("message_fts");
      expect(ftsReply.hits[0]!.reply_to?.local_id).toBe(10);
      expect(ftsReply.hits[0]!.mentions?.length).toBe(2);

      // FTS 与 shards 均支持 --type 过滤并给出精确计数
      const onlyAppmsg = searchMessages(ctx, "我先看文档", {
        inChat: "项目群A",
        msgType: "appmsg",
      });
      expect(onlyAppmsg.total_matched).toBe(1);
      expect(onlyAppmsg.hits[0]!.type_id).toBe("appmsg");
      const onlyText = searchMessages(ctx, "我先看文档", {
        inChat: "项目群A",
        msgType: "text",
        noFts: true,
      });
      expect(onlyText.total_matched).toBe(0);

      // FTS 孤儿行（无分片对应行，无法确认发言人）在传 --sender 时绝不猜测归属
      const orphanBySender = searchMessages(ctx, "立项审批-群A", {
        inChat: "项目群A",
        sender: ALICE,
      });
      expect(orphanBySender.total_matched).toBe(0);

      // 同名会话歧义（“项目群”匹配群A和群B）直接报错，不静默漏查
      expect(() => searchMessages(ctx, "立项审批", { inChat: "项目群" })).toThrow("会话名不唯一");
    } finally {
      ctx.close();
    }
  });
});

describe("CLI 子进程端到端验证（隔离合成库）", () => {
  const runCli = (args: string[]) => {
    const proc = Bun.spawnSync(["bun", "run", "src/main.ts", ...args], {
      cwd: join(import.meta.dir, ".."),
      env: {
        ...process.env,
        HOME: CLI_HOME,
        WX_FILES_ROOT: ROOT,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      code: proc.exitCode,
      stdout: proc.stdout.toString("utf8"),
      stderr: proc.stderr.toString("utf8"),
    };
  };

  test("wx search 支持 --in/--until/--sender/--offset/-n/--no-fts 并输出可靠计数与截断状态", () => {
    const r = runCli([
      "search",
      "季度进度",
      "--account",
      ACCOUNT,
      "--in",
      "项目群A",
      "--sender",
      "小艾",
      "-n",
      "2",
      "--offset",
      "0",
    ]);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.source).toBe("message_fts");
    expect(out.count).toBe(2);
    expect(out.total_matched).toBe(4);
    expect(out.has_more).toBe(true);
    expect(out.truncated).toBe(true);
    expect(out.truncation_reason).toBe("limit");
    expect(out.meta.status).toBe("windowed");
    expect(out.results.map((x: { local_id: number }) => x.local_id)).toEqual([203, 202]);

    // 恰好满页 + --no-fts
    const exact = runCli([
      "search",
      "季度进度",
      "--account",
      ACCOUNT,
      "--in",
      "项目群A",
      "--sender",
      ALICE,
      "-n",
      "4",
      "--no-fts",
    ]);
    expect(exact.code).toBe(0);
    const exactOut = JSON.parse(exact.stdout);
    expect(exactOut.source).toBe("shards");
    expect(exactOut.count).toBe(4);
    expect(exactOut.total_matched).toBe(4);
    expect(exactOut.has_more).toBe(false);
    expect(exactOut.truncated).toBe(false);
    expect(exactOut.truncation_reason).toBeNull();
  });

  test("wx history 输出结构化 reply_to / mentions 并兼容 --yaml", () => {
    const r = runCli(["history", "项目群A", "--account", ACCOUNT, "-n", "50"]);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    const m14 = out.messages.find((m: { local_id: number }) => m.local_id === 14);
    expect(m14.reply_to.server_id).toBe(SVR_CAROL_REPLY);
    expect(m14.reply_to.local_id).toBe(12);
    expect(m14.reply_to.quoted).toBe("@小艾\u2005收到，我先看文档");
    expect(m14.mentions).toHaveLength(2);

    const yamlRes = runCli([
      "history",
      "项目群A",
      "--account",
      ACCOUNT,
      "--sender",
      "小卡",
      "-n",
      "5",
      "--yaml",
    ]);
    expect(yamlRes.code).toBe(0);
    expect(yamlRes.stdout).toContain("reply_to:");
    expect(yamlRes.stdout).toContain("mentions:");
    expect(yamlRes.stdout).toContain("total_matched:");
  });
});
