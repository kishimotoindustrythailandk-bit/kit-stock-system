"use client";

import { useEffect, useRef, useState } from "react";
import { renderSplitLabels, splitLabelPayload, type SplitTagLabel } from "./split-tag-label";
import { openRpp04SplitAndroidBridge } from "./rpp04-direct-print";
import { arrangePickQr } from "./arrange-batch-tag";

export type OpenArrangeBatch = { id: string; stockTagCode: string; materialCode: string; boxes: number; quantity: number; availableQty: number };
type BatchHistory = { id: string; stockTagCode: string; issuedAt: string };
type BatchPrint = { id: string; issuedAt: string; labels: SplitTagLabel[]; omitted: number };

export default function ArrangeBatchPanel({ active, onActive, revision, busy, onPrinting }: {
  active: OpenArrangeBatch | null; onActive: (batch: OpenArrangeBatch | null) => void; revision: number; busy: boolean; onPrinting: (printing: boolean) => void;
}) {
  const [open, setOpen] = useState<OpenArrangeBatch[]>([]);
  const [history, setHistory] = useState<BatchHistory[]>([]);
  const [paper, setPaper] = useState<"a4" | "100x55">(() =>
    typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent) ? "100x55" : "a4");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [printing, setPrinting] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const lock = useRef(false);
  const request = async <T,>(url: string, options?: RequestInit) => {
    const response = await fetch(url, { cache: "no-store", ...options });
    const data = await response.json() as T & { error?: string };
    if (!response.ok) throw new Error(data.error || "ทำรายการไม่สำเร็จ");
    return data;
  };
  useEffect(() => {
    const controller = new AbortController();
    void request<{ open: OpenArrangeBatch[]; issued: BatchHistory[] }>("/api/arrange-tag-batches", { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) { setOpen(result.open); setHistory(result.issued); } })
      .catch((error: Error) => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [revision, refresh]);

  const activeRow = open.find((batch) => batch.id === active?.id) || active;
  async function printBatch(id: string, finish: boolean) {
    if (lock.current || busy) return;
    lock.current = true;
    setPrinting(true);
    onPrinting(true);
    setError("");
    setMessage("");
    const popup = paper === "a4" ? window.open("", "_blank", "width=930,height=850") : null;
    try {
      if (paper === "a4" && !popup) throw new Error("กรุณาอนุญาตหน้าต่างพิมพ์ แล้วกดอีกครั้ง");
      if (popup) { popup.opener = null; popup.document.body.textContent = "กำลังเตรียมชุด Tag…"; }
      const result = finish
        ? await request<BatchPrint>("/api/arrange-tag-batches", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }),
        })
        : await request<BatchPrint>(`/api/arrange-tag-batches?id=${encodeURIComponent(id)}`);
      if (finish && active?.id === id) onActive(null);
      if (!result.labels.length) throw new Error("ไม่มีป้ายที่พิมพ์ได้ ป้ายเดิมถูกใช้หรือยอดคงเหลือเปลี่ยนแล้ว");
      const qrcode = await import("qrcode");
      const qrs = await Promise.all(result.labels.map((label) => qrcode.toDataURL(
        label.kind === "delivery" && label.pickId ? arrangePickQr(label.pickId, label.sourceTagId)
          : splitLabelPayload(label, result.id, window.location.origin + "/"), { width: 500, margin: 4, errorCorrectionLevel: "M" },
      )));
      if (popup && !popup.closed) {
        popup.document.open();
        popup.document.write(renderSplitLabels(result.labels, result.id, result.issuedAt, qrs, "a4"));
        popup.addEventListener("load", () => { popup.focus(); popup.print(); }, { once: true });
        popup.document.close();
      } else if (paper === "100x55") {
        await openRpp04SplitAndroidBridge(result.labels.map((label, index) => ({
          ...label, labelId: result.id, issuedAt: result.issuedAt, qrDataUrl: qrs[index],
        })));
      } else throw new Error("หน้าต่างพิมพ์ถูกปิด กดพิมพ์ชุดเดิมจากประวัติได้");
      setMessage(`ส่งพิมพ์ ${result.labels.length} ป้ายในชุดเดียว${result.omitted ? ` · ข้าม ${result.omitted} ป้ายที่ถูกใช้หรือยอดเปลี่ยนแล้ว` : ""}`);
    } catch (caught) {
      popup?.close();
      setError(caught instanceof Error ? caught.message : "พิมพ์ไม่สำเร็จ");
    } finally {
      setRefresh((value) => value + 1);
      setPrinting(false);
      onPrinting(false);
      lock.current = false;
    }
  }

  return <section className="dispatch-round-status" aria-label="ชุดแบ่ง Tag">
    <header><div><h3>ชุดแบ่ง Tag · พิมพ์ทีเดียว</h3><small>สแกน Tag ต้นทางใบเดิมเพื่อจัดเพิ่ม เมื่อแบ่งเสร็จให้พิมพ์ทั้งชุด</small></div>
      <label>เครื่องพิมพ์ <select value={paper} disabled={printing} onChange={(event) => setPaper(event.target.value === "a4" ? "a4" : "100x55")}>
        <option value="a4">A4 เครื่องบริษัท</option><option value="100x55">Rongta RT4-E</option>
      </select></label></header>
    {activeRow && <div className="dispatch-staged-note"><b>{activeRow.stockTagCode} · {activeRow.materialCode}</b>
      <p>จัดแล้ว {activeRow.boxes} กล่อง รวม {activeRow.quantity} ชิ้น · เหลือใน Store {activeRow.availableQty} ชิ้น</p>
      <button type="button" className="button primary" disabled={printing || busy} onClick={() => void printBatch(activeRow.id, true)}>
        {printing ? "กำลังเตรียม Tag…" : "จบการแบ่งและพิมพ์ Tag"}
      </button></div>}
    {!activeRow && open.length > 0 && <div><p>มีชุดที่ยังไม่จบ เลือกเพื่อจัดต่อหรือพิมพ์</p>{open.map((batch) =>
      <button key={batch.id} type="button" className="button secondary" disabled={printing || busy} onClick={() => onActive(batch)}>{batch.stockTagCode} · {batch.boxes} กล่อง</button>)}</div>}
    {!activeRow && !open.length && <p>ยังไม่มีชุดเปิด · สแกน KIT Stock Tag เพื่อเริ่ม</p>}
    {message && <p role="status">{message}</p>}{error && <p role="alert">{error}</p>}
    {history.length > 0 && <details><summary>ประวัติชุด Tag / พิมพ์ชุดเดิม</summary>{history.map((batch) => <p key={batch.id}>
      <button type="button" className="button secondary" disabled={printing || busy} onClick={() => void printBatch(batch.id, false)}>พิมพ์ชุดเดิม</button> {batch.stockTagCode} · {new Date(batch.issuedAt).toLocaleString("th-TH", { timeZone: "Asia/Bangkok" })}
    </p>)}</details>}
  </section>;
}
