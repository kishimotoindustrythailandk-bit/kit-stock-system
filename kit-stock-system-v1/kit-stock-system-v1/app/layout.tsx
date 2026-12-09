import type { Metadata } from "next";
import "./globals.css";
import KitInstall from "./kit-install";

export const metadata: Metadata = {
  title: "Control Stock KIT",
  description: "ระบบนำเข้าแผนส่งงานและตัดยอด Due ด้วย QR Tag",
  other: { "codex-preview": "development" },
  manifest: "/kit.webmanifest",
  appleWebApp: { capable: true, title: "Control Stock KIT" },
  icons: { icon: "/favicon.svg", shortcut: "/favicon.svg" },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="th">
      <body>{children}<KitInstall /></body>
    </html>
  );
}
