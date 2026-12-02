import { dispatchMasterQr, parseDispatchMasterQr } from "./dispatch-master-qr";

export type MasterPrintPart = { materialCode: string; partName: string };

export function masterPrintLabels(parts: readonly MasterPrintPart[]) {
  const labels = new Map<string, MasterPrintPart & { payload: string }>();
  for (const part of parts) {
    const payload = dispatchMasterQr(part.materialCode);
    if (!parseDispatchMasterQr(payload)) {
      throw new Error(`Part No. ${part.materialCode} ไม่สามารถสร้าง QR Master Sample ได้`);
    }
    if (!labels.has(payload)) labels.set(payload, { ...part, payload });
  }
  return [...labels.values()];
}

export async function renderMasterPrint(
  popup: Window,
  labels: ReturnType<typeof masterPrintLabels>,
) {
  const doc = popup.document;
  doc.documentElement.lang = "th";
  doc.title = "KIT · Master Sample";
  doc.body.textContent = "กำลังสร้าง QR Master Sample…";
  const { toDataURL } = await import("qrcode");
  const style = doc.createElement("style");
  style.textContent = `
    @page{margin:8mm}
    *{box-sizing:border-box}
    body{font:16px Arial,sans-serif;color:#111;margin:0;padding:8px}
    .label-row{display:flex;flex-wrap:wrap;align-items:stretch;gap:4mm;margin-bottom:4mm}
    section{width:85mm;border:1px solid #111;padding:5mm;text-align:center;break-inside:avoid}
    h1,p{margin:2mm 0;overflow-wrap:anywhere}
    img{display:block;width:45mm;height:45mm;margin:0 auto}
    button{margin-bottom:4mm}
    @media print{body{padding:0}button{display:none}.label-row{break-inside:avoid;page-break-inside:avoid}}
  ` + (labels.length > 1 ? "@page{size:A4;margin:8mm}" : "");
  doc.head.appendChild(style);
  const sheet = doc.createElement("main");
  let row: HTMLDivElement | undefined;
  for (const [index, part] of labels.entries()) {
    if (popup.closed) return;
    const qr = await toDataURL(part.payload, { width: 360, margin: 4, errorCorrectionLevel: "M" });
    if (index % 2 === 0 || !row) {
      row = doc.createElement("div");
      row.className = "label-row";
      sheet.appendChild(row);
    }
    const label = doc.createElement("section");
    const title = doc.createElement("b");
    title.textContent = "KIT · MASTER SAMPLE";
    const code = doc.createElement("h1");
    code.textContent = part.materialCode;
    const name = doc.createElement("p");
    name.textContent = part.partName;
    const image = doc.createElement("img");
    image.alt = `QR Master Sample ${part.materialCode}`;
    image.src = qr;
    for (const element of [title, code, name, image]) label.appendChild(element);
    row.appendChild(label);
    await image.decode();
    // Let the preview stay responsive while preparing a long selection.
    if (index % 10 === 9) await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  if (popup.closed) return;
  const print = doc.createElement("button");
  print.textContent = `พิมพ์ QR Master ${labels.length} ใบ`;
  print.onclick = () => popup.print();
  doc.body.replaceChildren(print, sheet);
}
