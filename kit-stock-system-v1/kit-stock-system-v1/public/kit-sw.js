// Online-only: never cache authenticated pages, API responses or stock data.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", event => {
  if (event.request.mode !== "navigate") return;
  event.respondWith(fetch(event.request).catch(() => new Response(
    '<!doctype html><html lang="th"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Control Stock KIT</title><h1>ไม่ได้เชื่อมต่ออินเทอร์เน็ต</h1><p>กรุณาเชื่อมต่ออินเทอร์เน็ตแล้วเปิดระบบใหม่ เพื่อให้ยอด Stock ถูกต้อง</p><a href="/">ลองอีกครั้ง</a></html>',
    {status:503,headers:{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"}}
  )));
});