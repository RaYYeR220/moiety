import type { Metadata } from "next";

import { Protocol } from "@/components/app/protocol";

export const metadata: Metadata = { title: "Protocol" };

export default function ProtocolPage() {
  return <Protocol />;
}
