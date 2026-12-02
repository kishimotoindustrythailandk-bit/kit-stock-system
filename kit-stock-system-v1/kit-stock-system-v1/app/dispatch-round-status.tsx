"use client";

import { useEffect, useRef } from "react";
import type { RoundProgress } from "./dispatch-round-progress";

const fmt = (value: number) => value.toLocaleString("th-TH");
const statuses = { unscanned: "ยังไม่สแกน", pending: "สแกนแล้ว รอยืนยัน", partial: "ขายออกบางส่วน", complete: "ครบแล้ว", over: "ยอดเกินแผน" };

function Totals({ progress }: { progress: RoundProgress }) {
  return <p className="dispatch-round-totals">ตามแผน <b>{fmt(progress.planned)}</b> · ยืนยันขายออก <b>{fmt(progress.sold)}</b> · ยังขาด <b>{fmt(progress.missing)}</b> ชิ้น{progress.excess > 0 && <> · เกินแผน <b>{fmt(progress.excess)}</b> ชิ้น</>}</p>;
}

function Rows({ progress, onlyProblems = false }: { progress: RoundProgress; onlyProblems?: boolean }) {
  const rows = onlyProblems ? progress.rows.filter((row) => row.missing || row.excess) : progress.rows;
  return <div className="dispatch-round-table"><table>
    <thead><tr><th>Part / รายการ Due</th><th>ตามแผน</th><th>ขายออกแล้ว</th><th>ยังขาด</th><th>สถานะ</th></tr></thead>
    <tbody>{rows.map((row) => <tr key={row.id}>
      <th scope="row">{row.materialCode}<small>{row.materialDescription} · {row.doNo} / Seq {row.seq}</small></th>
      <td>{fmt(row.planned)}</td><td>{fmt(row.sold)}</td><td>{fmt(row.missing)}</td>
      <td data-progress-status={row.status}>{statuses[row.status]}{row.status === "partial" && row.pending && <small>มี Tag รอยืนยัน</small>}</td>
    </tr>)}</tbody>
  </table></div>;
}

export function DispatchRoundPanel({ progress, busy, disabled, onCheck }: {
  progress: RoundProgress; busy: boolean; disabled: boolean; onCheck: () => void;
}) {
  return <section className="dispatch-round-status" aria-label="สถานะการสแกนตามแผนส่ง">
    <header><div><h3>สถานะสแกนตามแผนส่ง</h3><small>ยอดครบเมื่อยืนยันขายออกครบทุกบรรทัด · รายการรอยืนยันแสดงเฉพาะเครื่องนี้</small></div>
      <button type="button" className="button primary" disabled={disabled || busy} onClick={onCheck}>{busy ? "กำลังตรวจยอดล่าสุด…" : "ตรวจจบรอบ"}</button></header>
    {progress.rows.length ? <><Totals progress={progress} /><Rows progress={progress} /></> : <p>ไม่พบรายการในแผนส่งสำหรับรอบนี้</p>}
  </section>;
}

export function DispatchRoundDialog({ progress, scopeLabel, changing, onClose, onContinue }: {
  progress: RoundProgress; scopeLabel: string; changing: boolean; onClose: () => void; onContinue: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    return () => { if (element?.open) element.close(); };
  }, []);
  const title = !progress.rows.length ? "ไม่พบแผนส่งของรอบนี้" : progress.complete ? "ส่งงานครบรอบแล้ว"
    : progress.missing ? "งานรอบนี้ยังไม่ครบ" : "ยอดขายออกไม่ตรงกับแผน";
  return <dialog ref={dialog} className="dispatch-round-dialog" aria-labelledby="dispatch-round-dialog-title" onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <h3 id="dispatch-round-dialog-title">{title}</h3><p>{scopeLabel}</p>
    <Totals progress={progress} />
    {progress.rows.length > 0 && !progress.complete && <Rows progress={progress} onlyProblems />}
    {changing && <p>เปลี่ยนรอบได้ แต่ยอดของรอบเดิมจะไม่เปลี่ยนและไม่ถูกนับว่าครบ</p>}
    <footer>
      <button type="button" className={changing ? "button primary" : "button secondary"} onClick={onClose} autoFocus>{progress.complete ? "ปิด" : "กลับไปตรวจรอบเดิม"}</button>
      {changing && <button type="button" className="button secondary" onClick={onContinue}>เปลี่ยนรอบต่อ</button>}
    </footer>
  </dialog>;
}
