"use client";

import { useEffect, useRef, useState } from "react";
import { renderSplitLabels, splitLabelPayload, type SplitTagLabel } from "./split-tag-label";
import { openRpp04SplitAndroidBridge } from "./rpp04-direct-print";
import { arrangePickQr } from "./arrange-batch-tag";
import type { RoundScope } from "./dispatch-round-progress";

type OpenArrangeBatch = { id: string; stockTagCode: string; materialCode: string; boxes: number; quantity: number; availableQty: number; wholeRound: number };
type BatchHistory = { id: string; stockTagCode: string; issuedAt: string };
type BatchPrint = { id: string; issuedAt: string; labels: SplitTagLabel[]; omitted: number };

export default function ArrangeBatchPanel({ scope, revision, busy, onPrinting }: {
  scope: RoundScope; revision: number; busy: boolean; onPrinting: (printing: boolean) => void;
}) {
  const [open, setOpen] = useState<OpenArrangeBatch[]>([]);
  const [history, setHistory] = useState<BatchHistory[]>([]);
  const [paper, setPaper] = useState<"a4" | "100x55">(() =>
    typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent) ? "100x55" : "a4");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [printing, setPrinting] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [loadedScope, setLoadedScope] = useState("");
  const lock = useRef(false);
  const { deliveryDate, deliveryTime, fact } = scope;
  const scopeKey = deliveryDate && deliveryTime && fact ? new URLSearchParams({ deliveryDate, deliveryTime, fact }).toString() : "";
  const request = async <T,>(url: string, options?: RequestInit) => {
    const response = await fetch(url, { cache: "no-store", ...options });
    const data = await response.json() as T & { error?: string };
    if (!response.ok) throw new Error(data.error || "ทำรายการไม่สำเร็จ");
    return data;
  };
  useEffect(() => {
    if (!scopeKey) return;
    const controller = new AbortController();
    void request<{ open: OpenArrangeBatch[]; issued: BatchHistory[] }>(`/api/arrange-tag-batches?${scopeKey}`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) { setOpen(result.open); setHistory(result.issued); setLoadedScope(scopeKey); } })
      .catch((error: Error) => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [scopeKey, revision, refresh]);

  const ready = Boolean(scopeKey && scopeKey === loadedScope);
  const printable = ready ? open.filter((batch) => batch.wholeRound) : [];
  async function printBatch(id?: string) {
    if (lock.current || busy || !ready || (!id && !printable.length)) return;
    lock.current = true;
    setPrinting(true);
    onPrinting(true);
    setError("");
    setMessage("");
    const popup = paper === "a4" ? window.open("", "_blank", "width=930,height=850") : null;
    try {
      if (paper === "a4" && !popup) throw new Error("กรุณาอนุญาตหน้าต่างพิมพ์ แล้วกดอีกครั้ง");
      if (popup) { popup.opener = null; popup.document.body.textContent = "กำลังเตรียมชุด Tag…"; }
      const result = id
        ? { batches: [await request<BatchPrint>(`/api/arrange-tag-batches?id=${encodeURIComponent(id)}&${scopeKey}`)], blocked: 0 }
        : await request<{ batches: BatchPrint[]; blocked: number }>("/api/arrange-tag-batches", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "round", ...scope }),
        });
      const items = result.batches.flatMap((batch) => batch.labels.map((label) => ({ label, labelId: batch.id, issuedAt: batch.issuedAt })));
      if (!items.length) throw new Error(result.blocked ? "บางชุดปิดไม่ได้ กรุณาตรวจรายการที่ค้าง" : "ไม่มีป้ายที่พิมพ์ได้ กรุณาตรวจประวัติชุด Tag");
      const qrcode = await import("qrcode");
      const qrs = await Promise.all(items.map(({ label, labelId }) => qrcode.toDataURL(
        label.kind === "delivery" && label.pickId ? arrangePickQr(label.pickId, label.sourceTagId)
          : splitLabelPayload(label, labelId, window.location.origin + "/"), { width: 500, margin: 4, errorCorrectionLevel: "M" },
      )));
      if (popup && !popup.closed) {
        popup.document.open();
        popup.document.write(renderSplitLabels(items.map((item) => item.label), items[0].labelId, items[0].issuedAt, qrs, "a4", items));
        popup.addEventListener("load", () => { popup.focus(); popup.print(); }, { once: true });
        popup.document.close();
      } else if (paper === "100x55") {
        await openRpp04SplitAndroidBridge(items.map(({ label, labelId, issuedAt }, index) => ({
          ...label, labelId, issuedAt, qrDataUrl: qrs[index],
        })));
      } else throw new Error("หน้าต่างพิมพ์ถูกปิด กดพิมพ์ชุดเดิมจากประวัติได้");
      setMessage(`ส่งพิมพ์ ${items.length} ป้ายในชุดเดียว${result.blocked ? ` · ยังปิดไม่ได้ ${result.blocked} ชุด` : ""}`);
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
    <header><div><h3>พิมพ์ Tag งานแบ่งตามรอบ</h3><small>กล่องเต็มทั้งใบใช้ Tag เดิม · เมื่อจัดเสร็จให้กดพิมพ์เฉพาะงานแบ่งของรอบที่เลือก</small></div>
      <label>เครื่องพิมพ์ <select value={paper} disabled={printing} onChange={(event) => setPaper(event.target.value === "a4" ? "a4" : "100x55")}>
        <option value="a4">A4 เครื่องบริษัท</option><option value="100x55">Rongta RT4-E</option>
      </select></label></header>
    {!scopeKey ? <p>เลือกวันที่ รอบส่ง และ FAC ให้ครบก่อนพิมพ์</p> : !ready ? <p>กำลังโหลดงานแบ่งของรอบนี้…</p> :
      <div className="dispatch-staged-note"><b>{deliveryDate} · รอบ {deliveryTime} · {fact}</b>
        {printable.length ? <><p>งานแบ่ง {printable.reduce((n, b) => n + b.boxes, 0)} รายการ จาก {printable.length} กล่องต้นทาง</p>
          <details><summary>ดูยอดคงเหลือแยกตาม Tag ต้นทาง</summary>{printable.map((batch) =>
            <p key={batch.id}>{batch.stockTagCode} · {batch.materialCode} · จัด {batch.quantity} ชิ้น · เหลือ {batch.availableQty} ชิ้น</p>)}</details>
          <button type="button" className="button primary" disabled={printing || busy} onClick={() => void printBatch()}>
            {printing ? "กำลังเตรียม Tag…" : "จบการแบ่งและพิมพ์ Tag ของรอบนี้"}
          </button></> : <p>ไม่มีงานแบ่งรอพิมพ์ในรอบนี้</p>}
        {open.some((batch) => !batch.wholeRound) && <p role="alert">มีชุดเก่าที่จัดข้ามรอบ ระบบไม่พิมพ์รวม กรุณาแจ้งผู้ดูแล</p>}
      </div>}
    {message && <p role="status">{message}</p>}{error && <p role="alert">{error}</p>}
    {ready && history.length > 0 && <details><summary>ประวัติชุด Tag ของรอบนี้ / พิมพ์ชุดเดิม</summary>{history.map((batch) => <p key={batch.id}>
      <button type="button" className="button secondary" disabled={printing || busy} onClick={() => void printBatch(batch.id)}>พิมพ์ชุดเดิม</button> {batch.stockTagCode} · {new Date(batch.issuedAt).toLocaleString("th-TH", { timeZone: "Asia/Bangkok" })}
    </p>)}</details>}
  </section>;
}
