import assert from "node:assert/strict";
import test from "node:test";
import QRCode from "qrcode";
import { renderStockLocationLabels, stockLocationQrPayload } from "../app/stock-location-label.ts";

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
