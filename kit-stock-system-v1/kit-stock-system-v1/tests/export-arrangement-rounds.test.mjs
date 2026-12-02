import test from "node:test";
import assert from "node:assert/strict";
import { summarizeArrangementRounds } from "../app/export-arrangement-rounds.ts";

const due = (id, reqQty, arrangedQty, scannedQty, scope = {}) => ({
  id, reqQty, arrangedQty, scannedQty, deliveryDate: "2026-12-02", deliveryTime: "09:00", fact: "FAC3",
  materialCode: "PART-" + id, doNo: "DO-" + id, seq: id, materialDescription: "", ...scope,
});

test("includes not-yet-shipped rounds, grouped separately by delivery day, time and FAC", () => {
  const rows = [
    due(1, 50, 50, 0), due(2, 100, 25, 75),
    due(3, 40, 0, 0, { deliveryTime: "10:00" }),
    due(4, 20, 0, 20, { fact: "FAC2" }),
    due(5, 10, 0, 0, { deliveryDate: "2026-12-01" }),
  ];
  const rounds = summarizeArrangementRounds(rows);
  assert.deepEqual(rounds.map((r) => [r.deliveryDate, r.deliveryTime, r.fact, r.missing]), [
    ["2026-12-02", "09:00", "FAC2", 0],
    ["2026-12-02", "09:00", "FAC3", 0],
    ["2026-12-02", "10:00", "FAC3", 40],
    ["2026-12-01", "09:00", "FAC3", 10],
  ]);
  assert.deepEqual([rounds[1].planned, rounds[1].staged, rounds[1].sent, rounds[1].incompleteLines], [150, 75, 75, 0]);
});

test("an excess on one DO line never covers a shortage on another", () => {
  const [round] = summarizeArrangementRounds([due(1, 50, 60, 0), due(2, 50, 0, 40)]);
  assert.equal(round.planned, round.staged + round.sent);
  assert.equal(round.missing, 10);
  assert.equal(round.incompleteLines, 1);
  assert.deepEqual(round.rows.map((row) => row.missing), [0, 10]);
});
