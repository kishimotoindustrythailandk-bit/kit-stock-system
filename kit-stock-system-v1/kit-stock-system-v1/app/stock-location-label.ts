export const STOCK_LOCATION_LABELS_PER_PAGE = 10;
export const stockLocationQrPayload = (code: string) => `KITLOC|${code}`;

const escape = (value: string) => value.replace(/[&<>"']/g, (char) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] || char);

type ShelfPart = { materialCode: string; partName: string };
type ShelfLabel = { code: string; qr: string; parts?: ShelfPart[] };

export function groupStockLocationParts(parts: ReadonlyArray<ShelfPart & { location: string; active: boolean | number }>) {
  const groups = new Map<string, Map<string, ShelfPart>>();
  for (const part of parts) {
    const code = part.location.trim().toUpperCase();
    if (!part.active || !code) continue;
    const materialCode = part.materialCode.trim();
    if (!materialCode) continue;
    if (!groups.has(code)) groups.set(code, new Map());
    groups.get(code)!.set(materialCode, { materialCode, partName: part.partName.trim() });
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([code, items]) => ({
    code, parts: [...items.values()].sort((a, b) => a.materialCode.localeCompare(b.materialCode)),
  }));
}

function splitShelfParts(parts: ShelfPart[]) {
  return Array.from({ length: Math.max(1, Math.ceil(parts.length / 5)) }, (_, page) =>
    parts.slice(page * 5, page * 5 + 5),
  );
}

export function renderStockLocationLabels(labels: ReadonlyArray<ShelfLabel>) {
  const cards = labels.flatMap(({ code, qr, parts = [] }) => {
    const chunks = splitShelfParts(parts);
    return chunks.map((chunk, index) => chunk.length
      ? `<section class="label with-parts"><div class="shelf"><small>KIT STOCK LOCATION</small>
        <img src="${escape(qr)}" alt="QR ${escape(code)}"><h1>${escape(code)}</h1></div>
        <div class="info"><small>Part No. / Part Name${chunks.length > 1 ? ` · ${index + 1}/${chunks.length}` : ""}</small>
        <ul>${chunk.map((part) => `<li><span class="part-line"><b>${escape(part.materialCode)}</b> — ${escape(part.partName || "—")}</span></li>`).join("")}</ul></div></section>`
      : `<section class="label"><img src="${escape(qr)}" alt="QR ${escape(code)}"><div class="info">
        <small>KIT STOCK LOCATION</small><h1>${escape(code)}</h1><p>สแกนชั้นก่อนรับเข้า Stock</p>
      </div></section>`);
  });
  const sheets = Array.from({ length: Math.ceil(cards.length / STOCK_LOCATION_LABELS_PER_PAGE) }, (_, page) => {
    const start = page * STOCK_LOCATION_LABELS_PER_PAGE;
    return `<main class="sheet" aria-label="หน้า ${page + 1}">${cards.slice(start, start + STOCK_LOCATION_LABELS_PER_PAGE).join("")}</main>`;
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
    .shelf{text-align:center;min-width:0;overflow-wrap:anywhere}.shelf h1{font-size:4mm;margin:0}.shelf small{font-size:2.3mm}
    .with-parts .info{align-self:start}.with-parts ul{list-style:none;padding:0;margin:1mm 0 0}
    .with-parts li{font-size:2.4mm;line-height:1.18;padding:0.55mm 0;border-top:1px solid #d5e1f1}
    .part-line{display:inline-block;white-space:nowrap;overflow-wrap:normal;transform-origin:left center}
    @media print{.toolbar{display:none}.sheet{break-after:page;page-break-after:always}
      .sheet:last-child{break-after:auto;page-break-after:auto}}
  </style></head><body><div class="toolbar"><button type="button" id="print-shelf-labels">พิมพ์ QR ชั้นวาง</button>
  <span> · A4 แนวตั้ง · 10 ช่องต่อหน้า · สเกล 100%</span></div>${sheets}
  <script>
    function fitPartLines(){
      document.querySelectorAll(".part-line").forEach(line=>{
        line.style.fontSize="";
        line.style.transform="";
        const available=line.parentElement.clientWidth;
        const width=line.getBoundingClientRect().width;
        if(available>0 && width>available){
          const font=parseFloat(getComputedStyle(line).fontSize);
          line.style.fontSize=(font*available/width*.98)+"px";
          const fittedWidth=line.getBoundingClientRect().width;
          if(fittedWidth>available) line.style.transform="scaleX("+(available/fittedWidth*.98)+")";
        }
      });
    }
    async function printShelves(){
      if(document.fonts) await document.fonts.ready;
      fitPartLines();
      window.print();
    }
    document.getElementById("print-shelf-labels").addEventListener("click",printShelves);
    window.addEventListener("beforeprint",fitPartLines);
    window.addEventListener("load",()=>setTimeout(printShelves,300));
  </script></body></html>`;
}
