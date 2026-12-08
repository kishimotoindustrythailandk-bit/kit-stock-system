import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { runInNewContext } from "node:vm";
import * as orm from "drizzle-orm";
import * as sqliteCore from "drizzle-orm/sqlite-core";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import ts from "typescript";

function loadModule(path, dependencies = {}) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const exports = {};
  runInNewContext(outputText, { exports, require: (name) => dependencies[name], Response, crypto });
  return exports;
}

const qr = loadModule("../app/dispatch-master-qr.ts");
test("Master identification is generated from Part No. and cannot be confused with KIT or Customer Tag", () => {
  assert.equal(qr.dispatchMasterQr(" abc26-f "), "KITMASTER|ABC26-F");
  assert.equal(qr.parseDispatchMasterQr(" kitmaster|abc26-f "), "ABC26-F");
  for (const raw of ["KITSTOCK|KITSTK-ABC", "ABC26-F", "KITMASTER|", "KITMASTER|A|B", "CUSTOMER|KITMASTER|ABC"]) {
    assert.equal(qr.parseDispatchMasterQr(raw), null);
  }
});

test("dispatch API requires a valid scoped Master, rejects wrong Part, and allows repeated KIT scans until Due is exhausted", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE app_sessions (id TEXT PRIMARY KEY);
      INSERT INTO app_sessions VALUES ('session-a'), ('session-b');
      CREATE TABLE stock_parts (material_code TEXT PRIMARY KEY, part_name TEXT, active INTEGER);
      INSERT INTO stock_parts VALUES ('PART-A','A',1), ('PART-B','B',1), ('OFF','Inactive',0);
      CREATE TABLE delivery_due_lines (id INTEGER PRIMARY KEY, delivery_date TEXT, delivery_time TEXT, fact TEXT, material_code TEXT, req_qty INTEGER, do_no TEXT, seq INTEGER, line TEXT, shop TEXT);
      INSERT INTO delivery_due_lines VALUES (1,'2026-12-02','09:00','FAC3','PART-A',50,'DO-A',1,'L','S'),
        (2,'2026-12-02','09:00','FAC3','PART-B',25,'DO-B',2,'L','S'),
        (3,'2026-12-02','10:00','FAC3','PART-A',50,'DO-C',3,'L','S');
      CREATE TABLE delivery_tag_scans (due_line_id INTEGER, qty INTEGER);
      CREATE TABLE stock_tags (id INTEGER, tag_id TEXT, material_code TEXT, job_no TEXT, production_date TEXT);
      INSERT INTO stock_tags VALUES (1,'KITSTK-A1','PART-A','J','2026-12-01'), (2,'KITSTK-A2','PART-A','J','2026-12-01'), (3,'KITSTK-B1','PART-B','J','2026-12-01');
      CREATE TABLE stock_picks (id INTEGER, due_line_id INTEGER, stock_tag_id INTEGER, picked_qty INTEGER, dispatched_qty INTEGER, picked_by_name TEXT, picked_at TEXT, status TEXT);
      INSERT INTO stock_picks VALUES (1,1,1,25,0,'U','','staged'), (2,1,2,25,0,'U','','staged'), (3,2,3,25,0,'U','','staged');
    `);
    db.exec(readFileSync(new URL("../migrations/0027_dispatch_master_sessions.sql", import.meta.url), "utf8"));
    db.exec(readFileSync(new URL("../migrations/0028_arrange_tag_batches.sql", import.meta.url), "utf8"));
    const binding = { prepare: (sql) => ({
      bind: (...args) => {
        const stmt = db.prepare(sql);
        const params = Object.fromEntries(args.map((value, index) => [`?${index + 1}`, value]));
        return { first: async () => stmt.get(params), all: async () => ({ results: stmt.all(params) }), run: async () => stmt.run(params) };
      },
    }) };
    let session = "session-a";
    const { POST } = loadModule("../app/api/due/route.ts", {
      "drizzle-orm": {}, "next/headers": { cookies: async () => ({ get: () => ({ value: session }) }) },
      "../../cloudflare-auth": { getCurrentUser: async () => ({ id: 1 }), hasPermission: () => true, SESSION_COOKIE: "kit_session" },
      "../../dispatch-master-qr": qr, "../../../db": { getDb: () => ({}) }, "../../../db/schema": {},
      "../../customer-part-code": loadModule("../app/customer-part-code.ts"),
      "../../arrange-batch-tag": loadModule("../app/arrange-batch-tag.ts"),
      "../../../runtime/env": { getRuntimeEnv: () => ({ DB: binding }) }, "../../audit-log": {},
    });
    const scope = { deliveryDate: "2026-12-02", deliveryTime: "09:00", fact: "FAC3" };
    const call = async (data) => {
      const response = await POST(new Request("https://test.invalid/api/due", { method: "POST", body: JSON.stringify({ ...scope, ...data }) }));
      return { status: response.status, ...await response.json() };
    };
    const select = (part, extra = {}) => call({ mode: "dispatch_master_verify", rawPayload: `KITMASTER|${part}`, ...extra });
    const kit = (code, masterToken, extra = {}) => call({ mode: "dispatch_kit_verify", rawPayload: `KITSTK-${code}`, masterToken, ...extra });
    for (const field of Object.keys(scope)) assert.equal((await select("PART-A", { [field]: "" })).status, 400);
    assert.equal((await select("OFF")).status, 404);
    assert.equal((await select("PART-A", { fact: "FAC9" })).status, 409);
    assert.equal((await kit("A1")).code, "master_required");
    const { token } = await select("PART-A");
    assert.ok(token);
    assert.equal((await kit("A1", token, { deliveryTime: "10:00" })).code, "master_required");
    session = "session-b";
    assert.equal((await kit("A1", token)).code, "master_required");
    session = "session-a";
    assert.equal((await kit("B1", token)).verdict, "wrong_master");
    assert.equal((await kit("A1", token)).kit.waitingQty, 25);
    db.exec("INSERT INTO delivery_tag_scans VALUES (1,25)");
    assert.equal((await kit("A2", token)).kit.waitingQty, 25);
    const customer = Array(23).fill("");
    Object.assign(customer, { 0: "DO-B", 6: "25", 10: "PART-B", 15: "20261202", 19: "2", 22: "TAG-B" });
    const body = { rawPayload: customer.join("|"), masterToken: token, selectedKits: [{ pickId: 1, stockTagCode: "KITSTK-A1" }] };
    assert.match((await call({ ...body, mode: "dispatch_verify" })).message, /ไม่ตรงกับ Master Sample PART-A/);
    assert.equal((await call(body)).status, 409);
    db.exec("INSERT INTO delivery_tag_scans VALUES (1,25)");
    assert.equal((await kit("A2", token)).code, "master_exhausted");
    const replacement = await select("PART-B");
    assert.ok(replacement.token);
    assert.equal((await kit("A2", token)).code, "master_required");
    assert.equal((await kit("B1", replacement.token)).verdict, "ready");
    const splitBatch = "BATCH-" + "A".repeat(32);
    db.prepare("UPDATE stock_picks SET arrange_batch_id=? WHERE id=3").run(splitBatch);
    const scanSplit = async (rawPayload) => call({ mode: "dispatch_kit_verify", rawPayload, masterToken: replacement.token });
    assert.equal((await scanSplit("KITPICK|3|KITSTK-B1")).verdict, "not_arranged");
    db.prepare("INSERT INTO arrange_tag_batches VALUES (?,3,3,'U','[]','2026-12-02')").run(splitBatch);
    assert.equal((await kit("B1", replacement.token)).verdict, "not_arranged");
    assert.equal((await scanSplit("KITPICK|1|KITSTK-B1")).verdict, "not_arranged");
    assert.equal((await scanSplit("KITPICK|3|KITSTK-B1")).kit.pickId, 3);
    db.exec("DELETE FROM app_sessions WHERE id = 'session-a'");
    assert.equal(db.prepare("SELECT count(*) AS n FROM dispatch_master_sessions").get().n, 0);
  } finally {
    db.close();
  }
});

test("dispatch UI blocks changing Master while a scan pair is pending and clears Master on scope changes", () => {
  const app = readFileSync(new URL("../app/delivery-control-app.tsx", import.meta.url), "utf8");
  const handler = app.slice(app.indexOf("function handleDispatchScan"), app.indexOf("async function selectDispatchMaster"));
  assert.match(handler, /if \(dispatchPairPending\)[\s\S]+return;[\s\S]+return selectDispatchMaster/);
  assert.match(app, /function applyDispatchScope[\s\S]*?resetDispatchMaster\(\);\s*setDispatchDueDate\(next\.deliveryDate\);\s*setDispatchDueTime\(next\.deliveryTime\);\s*setDispatchDueFact\(next\.fact\);/);
});

test("customer code transition preserves the KIT part and enforces scope, quantity and unique matching at dispatch", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const migrations = new URL("../migrations/", import.meta.url);
    for (const file of readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort()) {
      db.exec(readFileSync(new URL(file, migrations), "utf8"));
    }
    db.exec(`
      INSERT INTO app_sessions (id,user_id,expires_at) SELECT 'test',id,'2030-01-01' FROM app_users WHERE employee_code='ADMIN';
      INSERT INTO stock_parts (material_code,part_name,customer) VALUES ('SQ02N214G01-F','SIDE PLATE','MCP');
      INSERT INTO part_master_images (material_code,object_key) VALUES ('SQ02N214G01-F','master.jpg');
      INSERT INTO stock_tags (tag_id,material_code,qty,remaining_qty,job_no,production_date,printed_by_name,status)
        VALUES ('KITSTK-ALIAS','SQ02N214G01-F',200,200,'JOB','2026-12-01','Tester','in_stock');
      INSERT INTO delivery_imports (import_token,file_name,row_count,total_qty,imported_by_name,imported_by_email)
        VALUES ('alias-test','due.xlsx',1,50,'Tester','');
      INSERT INTO delivery_due_lines (import_id,source_key,do_no,seq,material_code,fact,line,shop,req_qty,delivery_date,delivery_time)
        SELECT id,'alias-test','DO-A',28,'SQ02N214G01-F','FAC2','L','S',50,'2026-12-02','09:00'
        FROM delivery_imports WHERE import_token='alias-test';
      INSERT INTO stock_picks (due_line_id,stock_tag_id,picked_qty,picked_by_name,picked_by_code)
        SELECT d.id,t.id,25,'Tester','T' FROM delivery_due_lines d,stock_tags t
        WHERE d.source_key='alias-test' AND t.tag_id='KITSTK-ALIAS';
    `);
    const binding = {
      prepare: (sql) => ({
        bind: (...args) => {
          const stmt = db.prepare(sql);
          const params = Object.fromEntries(args.map((value, index) => [`?${index + 1}`, value]));
          return { first: async () => stmt.get(params), all: async () => ({ results: stmt.all(params) }), run: () => stmt.run(params) };
        },
      }),
      batch: async (statements) => {
        db.exec("BEGIN");
        try {
          for (const stmt of statements) stmt.run();
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
    };
    const drizzleDb = drizzle(async (query, params) => {
      const stmt = db.prepare(query);
      stmt.setReturnArrays(true);
      return { rows: stmt.all(...params) };
    });
    const audit = [];
    const { POST } = loadModule("../app/api/due/route.ts", {
      "drizzle-orm": orm, "next/headers": { cookies: async () => ({ get: () => ({ value: "test" }) }) },
      "../../cloudflare-auth": { getCurrentUser: async () => ({ displayName: "Tester", employeeCode: "T", email: "" }), hasPermission: () => true },
      "../../dispatch-master-qr": qr, "../../../db": { getDb: () => drizzleDb },
      "../../customer-part-code": loadModule("../app/customer-part-code.ts"),
      "../../../db/schema": loadModule("../db/schema.ts", { "drizzle-orm": orm, "drizzle-orm/sqlite-core": sqliteCore }),
      "../../arrange-batch-tag": loadModule("../app/arrange-batch-tag.ts"),
      "../../../runtime/env": { getRuntimeEnv: () => ({ DB: binding }) },
      "../../audit-log": { writeAuditLog: async (_user, log) => audit.push(log) },
    });
    const scope = { deliveryDate: "2026-12-02", deliveryTime: "09:00", fact: "FAC2" };
    const call = async (data) => {
      const response = await POST(new Request("https://test.invalid/api/due", { method: "POST", body: JSON.stringify({ ...scope, ...data }) }));
      return { status: response.status, ...await response.json() };
    };
    const { token } = await call({ mode: "dispatch_master_verify", rawPayload: "KITMASTER|SQ02N214G01-F" });
    assert.ok(token);
    const pick = db.prepare("SELECT id FROM stock_picks WHERE stock_tag_id = (SELECT id FROM stock_tags WHERE tag_id='KITSTK-ALIAS')").get();
    const raw = (part, fields = {}) => {
      const slots = Array(23).fill("");
      Object.assign(slots, { 0: "DO-A", 6: "25", 10: part, 15: "20261202", 17: "L", 18: "S", 19: "28", 22: "CUSTOMER-QR", ...fields });
      return slots.join("|");
    };
    const scan = (rawPayload, mode = "dispatch_verify", extra = {}) => call({
      rawPayload, mode, masterToken: token, selectedKits: [{ pickId: pick.id, stockTagCode: "KITSTK-ALIAS" }], ...extra,
    });
    const alias = raw("SQ02N214G01-1");
    assert.equal((await scan(raw("SQ02N214G01-F"))).verdict, "ready");
    assert.equal((await scan(raw("SQ02N214G01"))).verdict, "ready");
    const preview = await scan(alias);
    assert.equal(preview.verdict, "ready");
    assert.equal(preview.tag.customerMaterialCode, "SQ02N214G01-1");
    assert.equal(preview.master.materialCode, "SQ02N214G01-F");
    assert.equal(preview.master.hasImage, true);
    assert.equal((await scan(raw("SQ02N214G01-2"))).verdict, "bad_tag");
    assert.equal((await scan(raw("SQ02N214G01-1", { 0: "OTHER-DO" }))).verdict, "no_due");
    assert.equal((await scan(alias, "dispatch_verify", { fact: "FAC3" })).code, "master_required");
    assert.equal((await scan(raw("SQ02N214G01-1", { 6: "26" }), "commit")).status, 409);
    db.exec("INSERT INTO stock_parts (material_code,customer,active) VALUES ('SQ02N214G01-1','OTHER',0)");
    assert.match((await scan(alias)).message, /จับคู่ Part ไม่ได้แบบเดียว/);
    assert.equal((await scan(alias, "commit")).status, 409);
    assert.equal(db.prepare("SELECT remaining_qty FROM stock_tags WHERE tag_id='KITSTK-ALIAS'").get().remaining_qty, 200);
    db.exec("DELETE FROM stock_parts WHERE material_code='SQ02N214G01-1'");
    assert.equal((await scan(alias, "commit")).status, 201);
    assert.equal((await scan(alias, "commit")).status, 409);
    const stock = db.prepare("SELECT material_code,remaining_qty FROM stock_tags WHERE tag_id='KITSTK-ALIAS'").get();
    assert.equal(stock.material_code, "SQ02N214G01-F");
    assert.equal(stock.remaining_qty, 175);
    assert.equal(db.prepare("SELECT raw_payload FROM delivery_tag_scans WHERE tag_id='CUSTOMER-QR'").get().raw_payload, alias);
    assert.equal(audit[0].details.customerMaterialCode, "SQ02N214G01-1");
  } finally {
    db.close();
  }
});
