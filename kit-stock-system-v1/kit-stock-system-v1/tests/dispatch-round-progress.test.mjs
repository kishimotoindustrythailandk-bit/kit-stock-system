import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
const exports = {};
runInNewContext(ts.transpileModule(read("../app/dispatch-round-progress.ts"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports });
const { summarizeDispatchRound } = exports;
const scope = { deliveryDate: "2026-12-02", deliveryTime: "02:00", fact: "FAC3" };
const row = (id, reqQty, scannedQty, extra = {}) => ({
  ...scope, id, materialCode: "PART-A", materialDescription: "Sample", doNo: "DO", seq: id, reqQty, scannedQty, ...extra,
});

test("round includes unarranged lines and separates pending tags from confirmed sales", () => {
  const progress = summarizeDispatchRound([
    row(1, 25, 0, { arrangedQty: 0 }), row(2, 30, 0), row(3, 50, 40), row(4, 80, 80),
    row(5, 900, 0, { fact: "FAC2" }), row(6, 900, 0, { deliveryTime: "09:00" }),
    row(7, 900, 0, { deliveryDate: "2026-12-03" }),
  ], scope, new Set([2, 3]));
  assert.deepEqual(Array.from(progress.rows, (entry) => entry.status), ["unscanned", "pending", "partial", "complete"]);
  assert.deepEqual([progress.planned, progress.sold, progress.missing, progress.complete], [185, 120, 65, false]);
  assert.equal(progress.rows[2].pending, true);
});

test("extra units on one Due line cannot hide shortages on another, even for the same Part", () => {
  const progress = summarizeDispatchRound([row(1, 10, 15), row(2, 10, 5)], scope);
  assert.deepEqual([progress.planned, progress.sold, progress.missing, progress.excess, progress.complete], [20, 20, 5, 5, false]);
  assert.equal(summarizeDispatchRound([row(1, 10, 10)], scope).complete, true);
  assert.equal(summarizeDispatchRound([], scope).complete, false);
});

test("both UI actions check fresh Due before showing a warning or changing scope", () => {
  const app = read("../app/delivery-control-app.tsx");
  const dialog = read("../app/dispatch-round-status.tsx");
  assert.match(app, /onCheck=\{\(\) => void checkDispatchRound\(\)\}/);
  assert.equal((app.match(/onChange=\{\(event\) => void checkDispatchRound\(/g) || []).length, 3);
  assert.match(app, /const latest = await loadDue\(AbortSignal\.timeout[\s\S]*?summarizeDispatchRound\(latest\.dues, scope,[\s\S]*?if \(next && progress\.complete\) applyDispatchScope\(next\);\s*else setDispatchRoundDialog/);
  assert.match(app, /\|\| \(next && dispatchPairPending\)/);
  assert.match(dialog, /กลับไปตรวจรอบเดิม/);
  assert.match(dialog, /เปลี่ยนรอบต่อ/);
});
