import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "Moiety — prediction markets on Cardano",
  description:
    "Lock one ada, get a YES half and a NO half. Trade either on a batcherless order book; the winning half redeems for one ada.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
