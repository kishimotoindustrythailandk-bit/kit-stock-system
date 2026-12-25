import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { runInNewContext } from "node:vm";
import ts from "typescript";

function load(path, dependencies = {}) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  runInNewContext(outputText, { exports, require: (name) => dependencies[name], Response });
  return exports;
}

test("Due import previews mixed suffixes and prevents duplicates without changing existing Part or Stock", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const migrations = new URL("../migrations/", import.meta.url);
  for (const file of readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(file, migrations), "utf8"));
  }
  db.exec(`
    INSERT INTO stock_parts (material_code,part_name,customer) VALUES ('SQ02N214G01-F','SIDE PLATE','MCP');
    INSERT INTO part_master_images (material_code,object_key) VALUES ('SQ02N214G01-F','master.jpg');
    INSERT INTO part_actual_images (material_code,object_key) VALUES ('SQ02N214G01-F','actual.jpg');
    INSERT INTO stock_tags (tag_id,material_code,qty,remaining_qty,job_no,production_date,printed_by_name)
      VALUES ('KITSTK-DUE-SUFFIX','SQ02N214G01-F',200,200,'JOB','2026-12-01','Tester');
  `);
  const statement = (query) => ({
    bind: (...args) => {
      const stmt = db.prepare(query);
      const params = Object.fromEntries(args.map((value, index) => [`?${index + 1}`, value]));
      return { first: async () => stmt.get(params), all: async () => ({ results: stmt.all(params) }), run: () => ({ results: stmt.all(params) }) };
    },
  });
  let concurrentWrite;
  const audit = [];
  const { POST } = load("../app/api/due-import/route.ts", {
    "../../customer-part-code": load("../app/customer-part-code.ts"),
    "../../api-error": load("../app/api-error.ts"),
    "../../cloudflare-auth": { getCurrentUser: async () => ({ displayName: "Tester", email: "" }), hasPermission: () => true },
    "../../../runtime/env": { getRuntimeEnv: () => ({ DB: {
      prepare: statement,
      batch: async (statements) => {
        if (concurrentWrite) { concurrentWrite(); concurrentWrite = null; }
        db.exec("BEGIN");
        try {
          const result = statements.map((stmt) => stmt.run());
          db.exec("COMMIT");
          return result;
        } catch (error) { db.exec("ROLLBACK"); throw error; }
      },
    } }) },
    "../../audit-log": { writeAuditLog: async (_user, log) => audit.push(log) },
  });
  const call = async (mode, importToken, rows, expectedMappings) => {
    const response = await POST(new Request("https://test.invalid/api/due-import", {
      method: "POST", body: JSON.stringify({ mode, importToken, fileName: "due.xlsx", rows, expectedMappings }),
    }));
    return { status: response.status, ...await response.json() };
  };
  const row = (seq, suffix = "-F", extra = {}) => ({
    sourceKey: `import|${seq}|${suffix}`, doNo: "DUE-SUFFIX", seq, materialCode: `SQ02N214G01${suffix}`,
    fact: "FAC2", line: "L", shop: "S", reqQty: 25, deliveryDate: "2026-12-02", deliveryTime: "09:00", ...extra,
  });
  const count = () => db.prepare("SELECT count(*) AS n FROM delivery_due_lines WHERE do_no='DUE-SUFFIX'").get().n;
  const rows = [row(1), row(2, "-1")];
  const preview = await call("preview", "first", rows);
  assert.deepEqual(preview.issues, []);
  assert.deepEqual(preview.mappings, [{ row: 2, from: "SQ02N214G01-1", to: "SQ02N214G01-F" }]);
  assert.equal(count(), 0);
  assert.equal((await call("commit", "first", rows)).status, 409);
  assert.equal((await call("commit", "first", rows, preview.mappings)).status, 201);
  assert.equal(count(), 2);
  assert.equal(db.prepare("SELECT material_code FROM delivery_due_lines WHERE do_no='DUE-SUFFIX' AND seq=2").get().material_code, "SQ02N214G01-F");
  assert.equal(audit[0].details.customerCodeMappings[0].from, "SQ02N214G01-1");

  const repeated = [row(2, "-F", { sourceKey: "different-sheet-and-row", reqQty: 27 })];
  assert.match((await call("preview", "second", repeated)).issues[0].message, /อยู่|ในระบบแล้ว/);
  assert.equal((await call("commit", "second", repeated)).status, 409);
  assert.equal(count(), 2);
  assert.equal((await call("preview", "third", [row(3), row(3, "-1")])).issues[0].row, 2);
  assert.equal((await call("preview", "fourth", [row(3, "-1", { materialCode: "ZZZZZZZZZZZ-1" })])).issues.length, 1);
  db.exec("INSERT INTO stock_parts (material_code,customer,active) VALUES ('SQ02N214G01-1','OTHER',0)");
  assert.match((await call("preview", "fifth", [row(3, "-1")])).issues[0].message, /หลาย Part/);
  assert.deepEqual((await call("preview", "exact-sequences", [row(10), row(11)])).issues, []);
  db.exec("UPDATE stock_parts SET active=1 WHERE material_code='SQ02N214G01-1'");
  const exact = await call("preview", "exact-both", [row(12), row(13, "-1")]);
  assert.deepEqual(exact.issues, []);
  assert.deepEqual(exact.mappings, []);
  db.exec("DELETE FROM stock_parts WHERE material_code='SQ02N214G01-1'");

  const differentRound = [row(2, "-1", { sourceKey: "another-round", deliveryTime: "10:00" })];
  const next = await call("preview", "sixth", differentRound);
  assert.deepEqual(next.issues, []);
  assert.equal((await call("commit", "sixth", differentRound, next.mappings)).status, 201);
  assert.equal(count(), 3);

  const differentLots = [row(20, "-F", { lotNo: "LOT-A", sourceKey: "lot-a" }), row(20, "-1", { lotNo: "LOT-B", sourceKey: "lot-b" })];
  const lotPreview = await call("preview", "separate-lots", differentLots);
  assert.deepEqual(lotPreview.issues, []);
  assert.equal((await call("commit", "separate-lots", differentLots, lotPreview.mappings)).status, 201);
  assert.deepEqual(db.prepare("SELECT lot_no FROM delivery_due_lines WHERE seq=20 AND lot_no<>'' ORDER BY lot_no").all().map((item) => item.lot_no), ["LOT-A", "LOT-B"]);
  assert.equal((await call("preview", "repeat-lot", [row(20, "-1", { lotNo: "LOT-A", sourceKey: "repeat-a" })])).issues.length, 1);
  assert.equal((await call("preview", "same-file-lot", [row(21, "-F", { lotNo: "LOT-C", sourceKey: "c1" }), row(21, "-1", { lotNo: "lot-c", sourceKey: "c2" })])).issues.length, 1);

  const raceRows = [row(3), row(4, "-1")];
  const racePreview = await call("preview", "race", raceRows);
  concurrentWrite = () => db.exec(`
    INSERT INTO delivery_due_lines (import_id,source_key,do_no,seq,material_code,fact,line,shop,req_qty,delivery_date,delivery_time)
    SELECT id,'raced','DUE-SUFFIX',4,'SQ02N214G01-1','FAC2','L','S',25,'2026-12-02','09:00'
    FROM delivery_imports WHERE import_token='first'
  `);
  assert.equal((await call("commit", "race", raceRows, racePreview.mappings)).status, 409);
  assert.equal(db.prepare("SELECT count(*) AS n FROM delivery_imports WHERE import_token='race'").get().n, 0);
  assert.equal(count(), 6); // two Lots and the concurrent write were kept
  assert.equal(db.prepare("SELECT remaining_qty FROM stock_tags WHERE tag_id='KITSTK-DUE-SUFFIX'").get().remaining_qty, 200);
  assert.equal(db.prepare("SELECT object_key FROM part_master_images WHERE material_code='SQ02N214G01-F'").get().object_key, "master.jpg");
  assert.equal(db.prepare("SELECT object_key FROM part_actual_images WHERE material_code='SQ02N214G01-F'").get().object_key, "actual.jpg");
});
