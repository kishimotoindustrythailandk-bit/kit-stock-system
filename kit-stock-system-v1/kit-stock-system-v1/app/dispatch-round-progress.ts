export type RoundScope = { deliveryDate: string; deliveryTime: string; fact: string };
export type RoundDue = RoundScope & { id: number; materialCode: string; materialDescription: string; doNo: string; seq: number; reqQty: number; scannedQty: number };
type RoundLineStatus = "over" | "complete" | "partial" | "pending" | "unscanned";

export function summarizeDispatchRound(dues: RoundDue[], scope: RoundScope, pendingIds: ReadonlySet<number> = new Set()) {
  const rows = dues.filter((due) => due.deliveryDate === scope.deliveryDate
    && due.deliveryTime === scope.deliveryTime && due.fact === scope.fact).map((due) => {
    const planned = Number(due.reqQty);
    const sold = Number(due.scannedQty);
    const missing = Math.max(planned - sold, 0);
    const excess = Math.max(sold - planned, 0);
    const pending = pendingIds.has(due.id);
    const status: RoundLineStatus = excess ? "over" : !missing ? "complete" : sold > 0 ? "partial" : pending ? "pending" : "unscanned";
    return { ...due, planned, sold, missing, excess, pending, status };
  });
  return {
    rows,
    planned: rows.reduce((sum, row) => sum + row.planned, 0),
    sold: rows.reduce((sum, row) => sum + row.sold, 0),
    missing: rows.reduce((sum, row) => sum + row.missing, 0),
    excess: rows.reduce((sum, row) => sum + row.excess, 0),
    complete: rows.length > 0 && rows.every((row) => row.status === "complete"),
  };
}

export type RoundProgress = ReturnType<typeof summarizeDispatchRound>;
