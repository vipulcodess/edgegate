import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "EdgeGate Analytics — AI Gateway Telemetry",
  description:
    "Real-time request logs, KV cache hit-rate, USD saved, and p50/p95 latency for EdgeGate.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-zinc-950 text-zinc-100 antialiased">{children}</body>
    </html>
  );
}
