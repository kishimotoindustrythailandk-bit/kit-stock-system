import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import ts from "typescript";
import { createSplitLabels } from "../app/split-tag-label.ts";
import { AVAILABLE_STOCK_SQL } from "../app/stock-quantities.ts";
import { arrangePickQr, parseArrangePickQr, MAX_ARRANGE_BATCH_PICKS, validArrangeBatchId } from "../app/arrange-batch-tag.ts";

const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
const migration = read("../migrations/0028_arrange_tag_batches.sql");
const stock = read("../app/api/stock/route.ts");
const stage = stock.slice(stock.indexOf('if (action === "stage")')).match(/DB\.prepare\(`\s*(INSERT INTO stock_picks[\s\S]+?)`\)\.bind/)[1];
const compiled = ts.transpileModule(read("../app/api/arrange-tag-batches/route.ts"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const batch = "BATCH-" + "A".repeat(32);
const batch2 = "BATCH-" + "B".repeat(32);

function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE stock_tags(id INTEGER PRIMARY KEY, tag_id TEXT, material_code TEXT, job_no TEXT, production_date TEXT, remaining_qty INTEGER, status TEXT);
    CREATE TABLE stock_parts(material_code TEXT, part_name TEXT, customer TEXT, location TEXT);
    CREATE TABLE stock_picks(id INTEGER PRIMARY KEY, due_line_id INTEGER, stock_tag_id INTEGER NOT NULL, picked_qty INTEGER,
      dispatched_qty INTEGER, status TEXT, picked_by_name TEXT, picked_by_code TEXT, picked_at TEXT, updated_at TEXT);
    CREATE TABLE stock_allocations(stock_tag_id INTEGER, qty INTEGER, status TEXT);
    CREATE TABLE delivery_due_lines(id INTEGER PRIMARY KEY, delivery_date TEXT, delivery_time TEXT, fact TEXT, do_no TEXT, req_qty INTEGER);
    CREATE TABLE delivery_tag_scans(due_line_id INTEGER, qty INTEGER);
    INSERT INTO stock_tags VALUES (1,'KITSTK-A','PART','JOB','2026-12-01',500,'in_stock'),(2,'KITSTK-B','PART','JOB','2026-12-01',500,'in_stock');
    INSERT INTO delivery_due_lines VALUES (1,'2026-12-02','02:00','FAC3','DO-1',100),(2,'2026-12-02','02:00','FAC3','DO-2',200),
      (3,'2026-12-02','09:00','FAC3','DO-3',200);
    INSERT INTO stock_parts VALUES ('PART','Part','Customer','LOC');`);
  db.exec(migration);
  const bind = (args) => Object.fromEntries(args.map((arg, index) => [`?${index + 1}`, arg]));
  const DB = { prepare(sql) { return { bind(...args) {
    const stmt = db.prepare(sql), params = bind(args);
    return { first: async () => stmt.get(params), all: async () => ({ results: stmt.all(params) }), run: async () => stmt.run(params) };
  } }; } };
  let owner = "USER";
  const dependencies = {
    "../../cloudflare-auth": { getCurrentUser: async () => ({ employeeCode: owner, role: "delivery" }), hasPermission: () => true },
    "../../../runtime/env": { getRuntimeEnv: () => ({ DB }) },
    "../../split-tag-label": { createSplitLabels }, "../../stock-quantities": { AVAILABLE_STOCK_SQL },
    "../../arrange-batch-tag": { MAX_ARRANGE_BATCH_PICKS, validArrangeBatchId },
  };
  const exports = {};
  new Function("exports", "require", compiled)(exports, (key) => dependencies[key]);
  const stagePick = (due, tag, quantity, id = batch, operator = owner) => db.prepare(stage).run(bind([due, tag, quantity, "Operator", operator, id]));
  const finish = (id = batch) => exports.POST(new Request("https://kit.test/batch", { method: "POST", body: JSON.stringify({ id }) }));
  const get = (query = "") => exports.GET(new Request("https://kit.test/batch" + query));
  return { db, stagePick, finish, get, setOwner: (code) => { owner = code; } };
}

test("500 can be staged twice as 100 + 200 and printed once with one 200 Store label", async () => {
  const { db, stagePick, finish, get, setOwner } = setup();
  try {
    stagePick(1, 1, 100);
    assert.throws(() => stagePick(2, 1, 200, batch2));
    assert.throws(() => stagePick(2, 2, 200));
    assert.throws(() => stagePick(2, 1, 200, batch, "OTHER"));
    stagePick(2, 1, 200);
    const open = (await (await get()).json()).open[0];
    assert.deepEqual([open.boxes, open.quantity, open.availableQty], [2, 300, 200]);
    const response = await finish();
    assert.equal(response.status, 200);
    const issued = await response.json();
    assert.deepEqual(issued.labels.map((l) => [l.kind, l.qty]), [["delivery", 100], ["delivery", 200], ["remaining", 200]]);
    assert.notEqual(arrangePickQr(issued.labels[0].pickId, "KITSTK-A"), arrangePickQr(issued.labels[1].pickId, "KITSTK-A"));
    assert.deepEqual(parseArrangePickQr("KITPICK|2|KITSTK-A"), { pickId: 2, sourceTagId: "KITSTK-A" });
    assert.equal(parseArrangePickQr("KITSTK-A"), null);
    assert.deepEqual(await (await finish()).json(), issued);
    assert.deepEqual(await (await get("?id=" + batch)).json(), issued);
    assert.equal(db.prepare("SELECT count(*) AS n FROM arrange_tag_batches").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM stock_picks").get().n, 2);
    assert.equal(db.prepare("SELECT remaining_qty AS n FROM stock_tags WHERE id=1").get().n, 500);
    assert.throws(() => stagePick(3, 1, 200));
    setOwner("OTHER");
    assert.equal((await get("?id=" + batch)).status, 403);
    setOwner("USER");
    stagePick(3, 1, 200, batch2);
    const reprint = await (await get("?id=" + batch)).json();
    assert.equal(reprint.omitted, 1);
    assert.deepEqual(reprint.labels.map((l) => l.kind), ["delivery", "delivery"]);
    const second = await (await finish(batch2)).json();
    assert.deepEqual(second.labels.map((l) => [l.kind, l.qty]), [["delivery", 200]]);
  } finally { db.close(); }
});
