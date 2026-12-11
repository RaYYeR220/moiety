import type { Metadata, Viewport } from "next";
import { Funnel_Display, Funnel_Sans, IBM_Plex_Mono } from "next/font/google";
import type { ReactNode } from "react";

import { AppProviders } from "@/components/app/providers";
import { appConfig } from "@/lib/server/config";

import "./globals.css";
import "./app.css";
import "./landing.css";

const display = Funnel_Display({ subsets: ["latin"], weight: "variable", variable: "--font-display", display: "swap" });
const sans = Funnel_Sans({ subsets: ["latin"], weight: "variable", variable: "--font-sans", display: "swap" });
const mono = IBM_Plex_Mono({ subsets: ["latin"], weight: ["400", "500"], variable: "--font-mono", display: "swap" });

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: { default: "Moiety · Two bids make a market", template: "%s · Moiety" },
  description:
    "Prediction markets on Cardano. Lock one unit of collateral, get a YES half and a NO half; trade either on a batcherless order book; the winning half redeems for the unit, settled in the open by a bonded claim and a DAO court.",
};

export const viewport: Viewport = {
  themeColor: "#101412",
  colorScheme: "dark",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  const config = appConfig();
  return (
    <html lang="en" className={`${display.variable} ${sans.variable} ${mono.variable}`}>
      <body>
        <div className="grain" aria-hidden="true" />
        <AppProviders config={config}>{children}</AppProviders>
      </body>
    </html>
  );
}
