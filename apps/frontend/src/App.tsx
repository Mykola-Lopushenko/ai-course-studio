import { useRoutes, type RouteObject } from "react-router-dom";
import { PublicLayout } from "@/layouts/PublicLayout";
import { AppLayout } from "@/layouts/AppLayout";
import { ProtectedRoute } from "@/components/ProtectedRoute";
import { LandingPage } from "@/routes/LandingPage";
import { SignInPage } from "@/routes/auth/SignInPage";
import { DashboardPage } from "@/routes/DashboardPage";
import { CourseLibraryPage } from "@/routes/CourseLibraryPage";
import { CreateCoursePage } from "@/routes/CreateCoursePage";
import { CourseDetailPage } from "@/routes/CourseDetailPage";
import { CourseIntakeWizardPage } from "@/routes/CourseIntakeWizardPage";
import { CourseStudioLayout } from "@/routes/course/CourseStudioLayout";
import {
  CourseBriefPage,
  CourseOutlinePage,
  CourseResearchPage,
  CourseSetupPage,
  CourseStrategyPage,
} from "@/routes/course/CourseStagePages";
import { CourseLessonsPage } from "@/routes/course/CourseLessonsPage";
import { LessonWorkspacePage } from "@/routes/LessonWorkspacePage";
import { AccountSettingsPage } from "@/routes/AccountSettingsPage";
import { BillingPage } from "@/routes/BillingPage";
import { NotFoundView } from "@/components/feedback/NotFoundView";

/**
 * The application's route table as plain route objects, shared by the production data router (`router.tsx`) and by
 * `<App />`, which renders the same table through `useRoutes` so tests can still mount it under a MemoryRouter.
 * Paths, nesting, layouts and parameters are exactly the previous `<Routes>` tree (UX-3C.5A.5A router migration).
 */
export const appRoutes: RouteObject[] = [
  {
    element: <PublicLayout />,
    children: [
      { path: "/", element: <LandingPage /> },
      { path: "/sign-in", element: <SignInPage /> },
      { path: "*", element: <NotFoundView audience="public" /> },
    ],
  },
  {
    element: <ProtectedRoute />,
    children: [
      {
        element: <AppLayout />,
        children: [
          { path: "/app", element: <DashboardPage /> },
          { path: "/app/courses", element: <CourseLibraryPage /> },
          { path: "/app/courses/new", element: <CreateCoursePage /> },
          // UX-3B.3: the course workspace is a set of dedicated pages; the URL is the selected stage.
          {
            path: "/app/courses/:id",
            element: <CourseStudioLayout />,
            children: [
              { index: true, element: <CourseDetailPage /> },
              { path: "setup", element: <CourseSetupPage /> },
              { path: "brief", element: <CourseBriefPage /> },
              { path: "research", element: <CourseResearchPage /> },
              { path: "strategy", element: <CourseStrategyPage /> },
              { path: "outline", element: <CourseOutlinePage /> },
              { path: "lessons", element: <CourseLessonsPage /> },
            ],
          },
          { path: "/app/courses/:id/intake", element: <CourseIntakeWizardPage /> },
          { path: "/app/courses/:courseId/lessons/:lessonId", element: <LessonWorkspacePage /> },
          { path: "/app/billing", element: <BillingPage /> },
          { path: "/app/settings", element: <AccountSettingsPage /> },
          { path: "/app/*", element: <NotFoundView audience="app" /> },
        ],
      },
    ],
  },
];

export function App() {
  return useRoutes(appRoutes);
}
