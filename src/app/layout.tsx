import type { Metadata } from "next";
import { JetBrains_Mono } from "next/font/google";
import "./globals.css";

const jetbrains = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["400", "500", "700"],
  variable: "--font-mono",
});

export const metadata: Metadata = {
  title: "blackbox — flight recorder",
  description:
    "Token-efficiency analytics across mixed agent fleets: tokens per story point, $/SP, and model discipline signals.",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={jetbrains.variable}>
      <body>
        <nav className="topnav">
          <div className="brand">
            <span className="brand-name">blackbox</span>
            <span className="brand-sub">flight recorder</span>
          </div>
          <div className="tabs">
            <span className="tab tab-active">Efficiency</span>
          </div>
        </nav>
        {children}
      </body>
    </html>
  );
}
