import { useHealth } from "@/hooks/useHealth";
import { cn } from "@/lib/utils";

/**
 * Visible proof-of-wiring for local development: shows whether the backend
 * (and, transitively, Postgres) is actually reachable. Not meant to ship
 * on a real dashboard - it's Task 1's "display the backend connection
 * status in the development interface" requirement.
 */
export function HealthStatus() {
  const { data, isLoading, isError, error } = useHealth();

  if (isLoading) {
    return <StatusPill color="bg-muted-foreground" label="Checking backend..." />;
  }

  if (isError) {
    return (
      <StatusPill
        color="bg-red-500"
        label={`Backend unreachable (${error instanceof Error ? error.message : "unknown error"})`}
      />
    );
  }

  return (
    <StatusPill
      color={data?.database === "connected" ? "bg-green-500" : "bg-yellow-500"}
      label={`Backend ok - database ${data?.database}`}
    />
  );
}

function StatusPill({ color, label }: { color: string; label: string }) {
  return (
    <div className="inline-flex items-center gap-2 rounded-full border border-border px-3 py-1.5 text-sm">
      <span className={cn("h-2 w-2 rounded-full", color)} aria-hidden />
      <span>{label}</span>
    </div>
  );
}
