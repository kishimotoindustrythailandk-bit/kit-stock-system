"use client";

import { useRef, useState, type FormEvent } from "react";
import { PART_EXCEL_FIELDS, type PartExcelPreview, type PartExcelValues } from "./part-excel-update";

const labels = { partName: "ชื่อชิ้นงาน", customer: "ลูกค้า", location: "Location", standardQty: "จำนวนสูงสุดต่อกล่อง" };

async function request<T>(mode: "preview" | "apply", rows: unknown[]) {
  const response = await fetch("/api/part-excel-update", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode, rows }),
  });
  const data = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(data.error || "ทำรายการอัปเดต Part ไม่สำเร็จ");
  return data;
}

export default function PartExcelUpdatePanel({ parse, onUpdated }: {
  parse: (file: File) => Promise<PartExcelValues[]>;
  onUpdated: () => void | Promise<unknown>;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<PartExcelPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState("");
  const lock = useRef(false);

  async function run(mode: "preview" | "apply", event?: FormEvent) {
    event?.preventDefault();
    if (lock.current || !file || (mode === "apply" && !preview?.changes.length)) return;
    lock.current = true;
    setBusy(true);
    setMessage("");
    setProblem("");
    try {
      if (mode === "preview") {
        setPreview(null);
        setPreview(await request<PartExcelPreview>("preview", await parse(file)));
      } else if (preview) {
        setPreview(null);
        const result = await request<{ updated: number; conflicts: string[]; failed: boolean; unprocessed: number }>("apply", preview.changes);
        setMessage(`อัปเดตสำเร็จ ${result.updated} Part`);
        if (result.conflicts.length || result.failed) {
          setProblem([
            result.conflicts.length ? `ข้อมูลในทะเบียนเปลี่ยนไปหลังตรวจสอบ ${result.conflicts.length} Part: ${result.conflicts.join(", ")}` : "",
            result.failed ? `ยังประมวลผลไม่ครบ ${result.unprocessed} Part` : "",
            "กรุณาตรวจสอบไฟล์อีกครั้งก่อนยืนยันใหม่",
          ].filter(Boolean).join(" · "));
        }
        if (result.updated) await onUpdated();
      }
    } catch (caught) {
      setProblem(caught instanceof Error ? caught.message : "ทำรายการไม่สำเร็จ");
    } finally {
      setBusy(false);
      lock.current = false;
    }
  }

  return <>
    <p className="part-bundle-help">จับคู่ด้วย Part No. และอัปเดตเฉพาะรหัสที่มีอยู่แล้ว · ถ้าเว้นลูกค้าหรือ Location ว่าง จะคงค่าเดิม · ไม่แก้ยอด Stock, Tag, รูปภาพ หรือสถานะใช้งาน</p>
    <form className="part-excel-update-file" onSubmit={(event) => void run("preview", event)}>
      <label>ไฟล์ Excel ทะเบียน Part <input type="file" accept=".xlsx,.xls" disabled={busy} onChange={(event) => {
        setFile(event.target.files?.[0] || null); setPreview(null); setMessage(""); setProblem("");
      }} /></label>
      <button type="submit" className="button secondary" disabled={busy || !file}>{busy ? "กำลังประมวลผล…" : "ตรวจสอบค่าเดิมและค่าใหม่"}</button>
    </form>
    {message && <p role="status">{message}</p>}
    {problem && <p role="alert" className="part-bundle-warnings failed">{problem}</p>}
    {preview && <div className="part-bundle-preview">
      <p role="status">พร้อมอัปเดต <b>{preview.changes.length}</b> · ข้อมูลเหมือนเดิม <b>{preview.unchanged}</b> · ไม่พบรหัสในทะเบียน <b>{preview.missing.length}</b></p>
      {preview.missing.length > 0 && <details><summary>ดู Part No. ที่ไม่พบและจะไม่เพิ่ม</summary><p>{preview.missing.join(", ")}</p></details>}
      {preview.changes.length > 0 && <>
        <div className="table-wrap mobile-table-wrap part-excel-update-table"><table className="mobile-card-table" aria-label="เปรียบเทียบค่าเดิมและค่าใหม่">
          <thead><tr><th>Part No.</th><th>ข้อมูลที่เปลี่ยน</th><th>ค่าเดิม</th><th>ค่าใหม่</th></tr></thead>
          <tbody>{preview.changes.flatMap(({ before, after }) => PART_EXCEL_FIELDS.filter((field) => before[field] !== after[field]).map((field) =>
            <tr key={`${before.materialCode}:${field}`}><td data-label="Part No.">{before.materialCode}</td><td data-label="ข้อมูลที่เปลี่ยน">{labels[field]}</td>
              <td data-label="ค่าเดิม">{before[field] === "" ? "—" : before[field]}</td><td data-label="ค่าใหม่"><b>{after[field]}</b></td></tr>,
          ))}</tbody>
        </table></div>
        <div className="part-bundle-actions"><button type="button" className="button secondary" disabled={busy} onClick={() => setPreview(null)}>ยกเลิก</button>
          <button type="button" className="button primary" disabled={busy} onClick={() => void run("apply")}>ยืนยันอัปเดต {preview.changes.length} Part</button></div>
      </>}
    </div>}
  </>;
}
