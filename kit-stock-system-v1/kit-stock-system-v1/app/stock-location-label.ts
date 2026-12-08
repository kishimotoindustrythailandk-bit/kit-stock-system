export const STOCK_LOCATION_LABELS_PER_PAGE = 10;
export const stockLocationQrPayload = (code: string) => `KITLOC|${code}`;

const escape = (value: string) => value.replace(/[&<>"']/g, (char) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] || char);

export function renderStockLocationLabels(labels: ReadonlyArray<{ code: string; qr: string }>) {
  const sheets = Array.from({ length: Math.ceil(labels.length / STOCK_LOCATION_LABELS_PER_PAGE) }, (_, page) => {
    const start = page * STOCK_LOCATION_LABELS_PER_PAGE;
    return `<main class="sheet" aria-label="หน้า ${page + 1}">${labels.slice(start, start + STOCK_LOCATION_LABELS_PER_PAGE).map(({ code, qr }) =>
      `<section class="label"><img src="${escape(qr)}" alt="QR ${escape(code)}"><div class="info">
        <small>KIT STOCK LOCATION</small><h1>${escape(code)}</h1><p>สแกนชั้นก่อนรับเข้า Stock</p>
      </div></section>`,
    ).join("")}</main>`;
  }).join("");
  return `<!doctype html><html lang="th"><head><meta charset="utf-8"><title>QR ชั้นจัดเก็บ KIT · A4 10 ช่อง</title>
  <style>
    @page{size:A4 portrait;margin:8mm}
    *{box-sizing:border-box}
    body{margin:0;font-family:Arial,"Noto Sans Thai",sans-serif;color:#102b59}
    .toolbar{padding:8px 0}.toolbar button{font:inherit;padding:6px 12px}
    .sheet{width:194mm;display:grid;grid-template-columns:repeat(2,95mm);grid-auto-rows:53mm;gap:3mm 4mm}
    .label{display:grid;grid-template-columns:36mm minmax(0,1fr);gap:4mm;align-items:center;
      border:1px solid #185ed1;border-radius:2mm;padding:3mm;break-inside:avoid}
    .label img{display:block;width:36mm;height:36mm}
    .info{min-width:0;overflow-wrap:anywhere}.label small{font-size:2.65mm;font-weight:bold}
    .label h1{margin:1mm 0;font-size:5mm;line-height:1.15}.label p{margin:0;font-size:2.8mm}
    @media print{.toolbar{display:none}.sheet{break-after:page;page-break-after:always}
      .sheet:last-child{break-after:auto;page-break-after:auto}}
  </style></head><body><div class="toolbar"><button type="button" onclick="window.print()">พิมพ์ QR ชั้นวาง</button>
  <span> · A4 แนวตั้ง · 10 ช่องต่อหน้า · สเกล 100%</span></div>${sheets}
  <script>window.addEventListener("load",()=>setTimeout(()=>window.print(),300))</script></body></html>`;
}
