import type { Metadata } from "next";
import { JetBrains_Mono } from "next/font/google";
import "./globals.css";
import { LedgerIcon } from "@/components/ledger-icon";
import { NavTabs } from "@/components/nav-tabs";

const jetbrains = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["400", "500", "700"],
  variable: "--font-mono",
});

export const metadata: Metadata = {
  title: "blackbox — flight recorder",
  description:
    "Token-efficiency analytics across mixed agent fleets: tokens per story point, $/SP, and model discipline signals.",
  icons: {
    icon: [
      { url: "/icons/favicon-light.svg", media: "(prefers-color-scheme: light)" },
      { url: "/icons/favicon-dark.svg", media: "(prefers-color-scheme: dark)" },
    ],
    apple: "/icons/apple-touch-icon.svg",
  },
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={jetbrains.variable}>
      <body>
        <nav className="topnav">
          <div className="brand">
            {/* Burn is an efficiency-dashboard concern. Computing it here made every
                route scan the fleet ledger before rendering, including Agent loops. */}
            <LedgerIcon size={22} burn="no_data" style={{ alignSelf: "center" }} />
            <span className="brand-name">blackbox</span>
            <span className="brand-sub">flight recorder</span>
          </div>
          <NavTabs />
        </nav>
        {children}
      </body>
    </html>
  );
}
