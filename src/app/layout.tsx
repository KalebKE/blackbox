import type { Metadata } from "next";
import localFont from "next/font/local";
import "./globals.css";
import { LedgerIcon } from "@/components/ledger-icon";
import Link from "next/link";

const jetbrains = localFont({
  src: [
    { path: "../../public/fonts/JetBrainsMono-Regular.woff2", weight: "400" },
    { path: "../../public/fonts/JetBrainsMono-Medium.woff2", weight: "500" },
    { path: "../../public/fonts/JetBrainsMono-Bold.woff2", weight: "700" },
  ],
  display: "swap",
  variable: "--font-mono",
});

export const metadata: Metadata = {
  title: "blackbox — flight recorder",
  description:
    "Cost per assessed work unit and ranked model and workflow costs by task size.",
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
            <LedgerIcon size={22} burn="no_data" style={{ alignSelf: "center" }} />
            <span className="brand-name">blackbox</span>
            <span className="brand-sub">flight recorder</span>
          </div>
          <Link className="home-link" href="/" aria-current="page">Efficiency</Link>
        </nav>
        {children}
      </body>
    </html>
  );
}
