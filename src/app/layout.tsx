import type { Metadata } from "next";
import { JetBrains_Mono } from "next/font/google";
import "./globals.css";
import { LedgerIcon, type Burn } from "@/components/ledger-icon";
import { outputBurnState } from "@/lib/completion";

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

function currentBurn(): Burn {
  try {
    return outputBurnState();
  } catch {
    return "no_data";
  }
}

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  const burn = currentBurn();
  return (
    <html lang="en" className={jetbrains.variable}>
      <body>
        <nav className="topnav">
          <div className="brand">
            <LedgerIcon size={22} burn={burn} style={{ alignSelf: "center" }} />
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
