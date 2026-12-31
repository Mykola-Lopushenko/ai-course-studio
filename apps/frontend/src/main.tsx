import React from "react";
import ReactDOM from "react-dom/client";
import { MotionConfig } from "motion/react";
import { RouterProvider } from "react-router-dom";
import { createAppRouter } from "./router";
import { AppQueryProvider } from "@/lib/query-client";
import { AuthProvider } from "@/lib/auth-context";
import { ThemeProvider } from "@/theme/ThemeProvider";
import "./index.css";

// One data router for the whole page lifetime (never recreated by a render): native `useBlocker` needs it.
const router = createAppRouter();

// ThemeProvider is outermost and independent of auth/router/query state, so
// signing in or out never resets the theme.
//
// MotionConfig reducedMotion="user" is a safety net for every `motion/react`
// component: when the OS requests reduced motion, transform and layout
// animations are skipped (opacity and colour changes are kept). It does NOT
// affect CSS transitions or keyframes (covered by the
// `prefers-reduced-motion` rule in index.css) and existing explicit
// `useReducedMotion` handling is unchanged.
ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ThemeProvider>
      <MotionConfig reducedMotion="user">
        <AppQueryProvider>
          <AuthProvider>
            <RouterProvider router={router} />
          </AuthProvider>
        </AppQueryProvider>
      </MotionConfig>
    </ThemeProvider>
  </React.StrictMode>,
);
