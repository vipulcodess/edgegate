import { AnalyticsDashboard } from "@/components/AnalyticsDashboard";
import { fetchAnalyticsFromWorker } from "@/lib/analytics-client";
import { fetchPolicyFromWorker } from "@/lib/policy-client";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const [initialData, initialPolicy] = await Promise.all([
    fetchAnalyticsFromWorker({ window: "24h", limit: 100 }),
    fetchPolicyFromWorker(),
  ]);
  return <AnalyticsDashboard initialData={initialData} initialPolicy={initialPolicy} />;
}
