import { AnalyticsDashboard } from "@/components/AnalyticsDashboard";
import { fetchAnalyticsFromWorker } from "@/lib/analytics-client";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const initialData = await fetchAnalyticsFromWorker({ window: "24h", limit: 100 });
  return <AnalyticsDashboard initialData={initialData} />;
}
