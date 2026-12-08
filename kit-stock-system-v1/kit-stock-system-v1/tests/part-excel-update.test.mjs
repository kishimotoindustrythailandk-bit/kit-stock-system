import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import ts from "typescript";
import * as edit from "../app/part-excel-update.ts";

const compiled = ts.transpileModule(readFileSync(new URL("../app/api/part-excel-update/route.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

const source = { materialCode: "P-1", partName: "New name", customer: "", location: "", standardQty: 200 };
function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`CREATE TABLE stock_parts(material_code TEXT PRIMARY KEY,part_name TEXT,customer TEXT,location TEXT,standard_qty INTEGER,active INTEGER,updated_at TEXT);
    INSERT INTO stock_parts VALUES ('P-1','Old name',' Customer ','old-bin',100,0,'before');
    INSERT INTO stock_parts VALUES ('P-2','Same','C','R1',50,1,'before');
    CREATE TABLE stock_tags(material_code TEXT,qty INTEGER);
    INSERT INTO stock_tags VALUES ('P-1',100);`);
  const DB = {
    prepare(sql) {
      const stmt = sqlite.prepare(sql);
      return {
        all: async () => ({ results: stmt.all() }),
        bind: (...args) => ({ run: async () => ({ meta: stmt.run(Object.fromEntries(args.map((arg, i) => [`?${i + 1}`, arg]))) }) }),
      };
    },
    batch: async (statements) => Promise.all(statements.map((statement) => statement.run())),
  };
  let permitted = true;
  const audit = [];
  const dependencies = {
    "../../cloudflare-auth": { getCurrentUser: async () => ({}), hasPermission: (_, key) => key === "parts" || permitted },
    "../../../runtime/env": { getRuntimeEnv: () => ({ DB }) },
    "../../part-excel-update": edit,
    "../../audit-log": { writeAuditLog: async (_, event) => audit.push(event) },
  };
  const exports = {};
  new Function("exports", "require", compiled)(exports, (key) => dependencies[key]);
  const request = (mode, rows) => exports.POST(new Request("https://kit.test/api/part-excel-update", { method: "POST", body: JSON.stringify({ mode, rows }) }));
  return { sqlite, request, audit, deny: () => { permitted = false; } };
}

test("preview compares live values, distinguishes unchanged and new codes, and does not write", async () => {
  const { sqlite, request } = fixture();
  try {
    const preview = await (await request("preview", [
      source, { ...source, materialCode: "NO-SUCH-PART" },
      { materialCode: "P-2", partName: "Same", customer: "", location: "", standardQty: 50 },
    ])).json();
    assert.equal(preview.changes[0].before.standardQty, 100);
    assert.equal(preview.changes[0].after.standardQty, 200);
    assert.deepEqual(preview.missing, ["NO-SUCH-PART"]);
    assert.equal(preview.unchanged, 1);
    assert.equal(sqlite.prepare("SELECT standard_qty FROM stock_parts WHERE material_code='P-1'").get().standard_qty, 100);
  } finally { sqlite.close(); }
});

test("apply changes only reviewed fields and preserves blank optional values, active flag and existing Tag qty", async () => {
  const { sqlite, request, audit } = fixture();
  try {
    const preview = await (await request("preview", [source])).json();
    const applied = await (await request("apply", preview.changes)).json();
    assert.deepEqual(applied, { updated: 1, conflicts: [], failed: false, unprocessed: 0 });
    assert.deepEqual({ ...sqlite.prepare("SELECT part_name,customer,location,standard_qty,active FROM stock_parts WHERE material_code='P-1'").get() },
      { part_name: "New name", customer: " Customer ", location: "old-bin", standard_qty: 200, active: 0 });
    assert.equal(sqlite.prepare("SELECT qty FROM stock_tags").get().qty, 100);
    assert.equal(audit[0].action, "update_parts_excel");
  } finally { sqlite.close(); }
});

test("rejects duplicate and invalid rows, rejects unauthorized apply, and skips stale edits without overwriting", async () => {
  const { sqlite, request, deny } = fixture();
  try {
    assert.equal((await request("preview", [source, { ...source, materialCode: " p-1 " }])).status, 400);
    assert.equal((await request("preview", [{ ...source, standardQty: 2.5 }])).status, 400);
    const preview = await (await request("preview", [source])).json();
    sqlite.exec("UPDATE stock_parts SET location='OTHER' WHERE material_code='P-1'");
    assert.deepEqual((await (await request("apply", preview.changes)).json()).conflicts, ["P-1"]);
    assert.equal(sqlite.prepare("SELECT location FROM stock_parts WHERE material_code='P-1'").get().location, "OTHER");
    deny();
    assert.equal((await request("apply", preview.changes)).status, 403);
  } finally { sqlite.close(); }
});
