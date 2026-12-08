import assert from "node:assert/strict";
import test from "node:test";
import QRCode from "qrcode";
import { groupStockLocationParts, renderStockLocationLabels, stockLocationQrPayload } from "../app/stock-location-label.ts";

const labels = (count) => Array.from({ length: count }, (_, i) => ({ code: `RACK-${i + 1}`, qr: "data:image/png;base64,example" }));

test("prints up to ten distinct shelf labels per A4 sheet without empty sheets or duplicate labels", () => {
  for (const [count, expected] of [[1, [1]], [10, [10]], [11, [10, 1]], [20, [10, 10]], [23, [10, 10, 3]]]) {
    const html = renderStockLocationLabels(labels(count));
    const pages = [...html.matchAll(/<main class="sheet"[^>]*>(.*?)<\/main>/gs)];
    assert.deepEqual(pages.map((p) => [...p[1].matchAll(/<section class="label">/g)].length), expected);
    assert.deepEqual([...html.matchAll(/<h1>(.*?)<\/h1>/g)].map((match) => match[1]), labels(count).map(({ code }) => code));
    assert.match(html, /@page\{size:A4 portrait;margin:8mm\}/);
  }
});

test("keeps the scanned shelf prefix and escapes the displayed shelf name", async () => {
  const code = "RACK-A&1";
  const payload = stockLocationQrPayload(code);
  assert.equal(payload, "KITLOC|RACK-A&1");
  const qr = await QRCode.toDataURL(payload, { width: 440, margin: 4, errorCorrectionLevel: "M" });
  const html = renderStockLocationLabels([{ code, qr }]);
  assert.match(html, /<h1>RACK-A&amp;1<\/h1>/);
  assert.ok(html.includes(qr));
});

test("lists several active Part numbers and names on one label for the same normalized shelf", () => {
  const groups = groupStockLocationParts([
    { materialCode: "P-2", partName: "Washer", location: " a-01 ", active: 1 },
    { materialCode: "P-1", partName: "Bolt <QC>", location: "A-01", active: true },
    { materialCode: "P-OFF", partName: "Inactive Part", location: "A-01", active: false },
    { materialCode: "P-3", partName: "Nut", location: "A-02", active: true },
  ]);
  assert.equal(groups.length, 2);
  const [first, second] = renderStockLocationLabels(groups.map((g) => ({ ...g, qr: g.code }))).split("</section>");
  assert.match(first, /<h1>A-01<\/h1>/);
  assert.match(first, /<b>P-1<\/b> — Bolt &lt;QC&gt;/);
  assert.match(first, /<b>P-2<\/b> — Washer/);
  assert.doesNotMatch(first, /P-OFF|P-3/);
  assert.match(second, /<h1>A-02<\/h1>[\s\S]*<b>P-3<\/b> — Nut/);
});

test("continues a crowded shelf on numbered labels without dropping a Part or changing the QR", () => {
  const parts = Array.from({ length: 51 }, (_, i) => ({ materialCode: `P-${i}`, partName: "Nut" }));
  const html = renderStockLocationLabels([{ code: "A-01", qr: "same-qr", parts }]);
  const pages = [...html.matchAll(/<main class="sheet"[^>]*>(.*?)<\/main>/gs)];
  assert.deepEqual(pages.map(([page]) => [...page.matchAll(/src="same-qr"/g)].length), [10, 1]);
  assert.match(html, /1\/11/);
  assert.match(html, /11\/11/);
  assert.deepEqual([...html.matchAll(/<li><b>(P-\d+)<\/b>/g)].map((match) => match[1]), parts.map((p) => p.materialCode));
});
