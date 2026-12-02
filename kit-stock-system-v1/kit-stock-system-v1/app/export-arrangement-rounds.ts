import type { RoundDue } from "./dispatch-round-progress";

export function summarizeArrangementRounds<T extends RoundDue & { arrangedQty: number }>(dues: readonly T[]) {
  type Row = { due: T; planned: number; staged: number; sent: number; missing: number };
  const rounds = new Map<string, {
    key: string; deliveryDate: string; deliveryTime: string; fact: string;
    rows: Row[]; planned: number; staged: number; sent: number; missing: number; incompleteLines: number;
  }>();
  for (const due of dues) {
    const { deliveryDate, deliveryTime, fact } = due;
    const key = JSON.stringify([deliveryDate, deliveryTime, fact]);
    let round = rounds.get(key);
    if (!round) {
      round = { key, deliveryDate, deliveryTime, fact, rows: [], planned: 0, staged: 0, sent: 0, missing: 0, incompleteLines: 0 };
      rounds.set(key, round);
    }
    const planned = Number(due.reqQty);
    // arrangedQty is still waiting for dispatch. Add the quantity already sent,
    // but calculate each shortfall separately so excess cannot cover another line.
    const staged = Number(due.arrangedQty || 0);
    const sent = Number(due.scannedQty || 0);
    const missing = Math.max(planned - staged - sent, 0);
    round.rows.push({ due, planned, staged, sent, missing });
    round.planned += planned;
    round.staged += staged;
    round.sent += sent;
    round.missing += missing;
    if (missing > 0) round.incompleteLines += 1;
  }
  return [...rounds.values()].sort((a, b) =>
    b.deliveryDate.localeCompare(a.deliveryDate) || a.deliveryTime.localeCompare(b.deliveryTime) || a.fact.localeCompare(b.fact),
  );
}
