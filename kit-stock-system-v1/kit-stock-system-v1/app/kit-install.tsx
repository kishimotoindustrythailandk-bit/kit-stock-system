"use client";
import { useEffect, useState } from "react";
type InstallEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: string }> };
export default function KitInstall() {
  const [promptEvent, setPromptEvent] = useState<InstallEvent | null>(null);
  const [installed, setInstalled] = useState(true);
  const [help, setHelp] = useState(false);
  useEffect(() => {
    const media = window.matchMedia("(display-mode: standalone)");
    const check = () => setInstalled(media.matches || Boolean((navigator as Navigator & { standalone?: boolean }).standalone));
    const onPrompt = (event: Event) => { event.preventDefault(); setPromptEvent(event as InstallEvent); };
    const onInstalled = () => { setInstalled(true); setPromptEvent(null); setHelp(false); };
    check();
    media.addEventListener("change", check);
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    if ("serviceWorker" in navigator) void navigator.serviceWorker.register("/kit-sw.js").catch(() => {});
    return () => { media.removeEventListener("change", check); window.removeEventListener("beforeinstallprompt", onPrompt); window.removeEventListener("appinstalled", onInstalled); };
  }, []);
  if (installed) return null;
  async function install() {
    if (!promptEvent) { setHelp(v => !v); return; }
    try { await promptEvent.prompt(); const choice = await promptEvent.userChoice; if (choice.outcome === "accepted") setInstalled(true); }
    catch { setHelp(true); }
    finally { setPromptEvent(null); }
  }
  return <aside style={{position:"fixed",bottom:12,right:12,zIndex:40,maxWidth:"min(320px, calc(100vw - 24px))"}}>
    {help && <div role="status" style={{background:"#fff",color:"#172033",padding:12,border:"1px solid #cbd5e1",borderRadius:10,marginBottom:8}}>Android: Chrome → เมนู ⋮ → ติดตั้งแอป<br/>iPhone: Safari → แชร์ → เพิ่มไปยังหน้าจอโฮม<br/>Windows: Chrome หรือ Edge → เมนู → ติดตั้งแอป</div>}
    <button type="button" onClick={install} style={{background:"#0C79D8",color:"#fff",border:0,borderRadius:10,padding:"10px 14px",cursor:"pointer"}}>ติดตั้งแอป KIT</button>
  </aside>;
}