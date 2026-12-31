import { Outlet, useLocation } from "react-router-dom";
import { motion, useReducedMotion } from "motion/react";
import { AppShell } from "@/components/layout/AppShell";
import { RouteErrorBoundary } from "@/components/feedback/RouteErrorBoundary";

/**
 * Shell for the authenticated product. The
 * shell itself lives in `components/layout/AppShell`; this route layout adds
 * the routed page: an entrance transition (skipped for reduced motion) and a
 * route error boundary that resets on every pathname change so the shell
 * stays usable when a page throws while rendering.
 */
export function AppLayout() {
  const location = useLocation();
  const reduceMotion = useReducedMotion();

  return (
    <AppShell>
      <RouteErrorBoundary resetKey={location.pathname} recovery={{ to: "/app", label: "Go to Dashboard" }}>
        <motion.div
          key={location.pathname}
          initial={reduceMotion ? undefined : { opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.2 }}
        >
          <Outlet />
        </motion.div>
      </RouteErrorBoundary>
    </AppShell>
  );
}
