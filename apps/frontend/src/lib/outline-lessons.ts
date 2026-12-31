import type { OutlineLesson, OutlineModule, OutlineVersion } from "@ai-course-builder/shared";

export interface FlatLesson {
  lesson: OutlineLesson;
  module: OutlineModule;
  index: number;
  /**
   * 1-based position of `module` among the outline's modules, in
   * module.order - the same numbering ScriptsPanel's "Module N" micro-label
   * and OutlineVersionPanel's "N.M" lesson numbers already use. Added for
   * LessonWorkspacePage's header (Task: Lesson Script Workspace UX), which
   * previously showed only the global flat index ("Lesson N of total") and
   * needs the module-scoped "N.M" form to stay consistent with those.
   */
  moduleNumber: number;
  /**
   * 1-based position of `lesson` within its own module, in lesson.order -
   * paired with moduleNumber to form the "N.M" lesson number.
   */
  lessonNumberInModule: number;
}

/**
 * Flattens modules[].lessons[] in module order, then lesson order within
 * each module - the ordering LessonWorkspacePage's "Lesson N of total"
 * indicator and prev/next navigation are derived from. Pulled out of
 * LessonWorkspacePage (where it originated) into this shared module so
 * other lesson-listing surfaces can reuse the same ordering rules; see
 * groupLessonsByModule below for the module-preserving variant
 * ScriptsPanel uses.
 */
export function flattenLessons(outline: OutlineVersion): FlatLesson[] {
  const modules = [...outline.modules].sort((a, b) => a.order - b.order);
  const flat: FlatLesson[] = [];
  modules.forEach((module, moduleIdx) => {
    const lessons = [...module.lessons].sort((a, b) => a.order - b.order);
    lessons.forEach((lesson, lessonIdx) => {
      flat.push({
        lesson,
        module,
        index: flat.length,
        moduleNumber: moduleIdx + 1,
        lessonNumberInModule: lessonIdx + 1,
      });
    });
  });
  return flat;
}

export interface LessonModuleGroup {
  module: OutlineModule;
  lessons: OutlineLesson[];
}

/**
 * Groups a course's lessons by their parent module, preserving the exact
 * module and lesson order of the given outline version (module.order,
 * then lesson.order within each module) - the same ordering
 * flattenLessons uses, but keeping the module boundaries instead of
 * flattening past them. Used by ScriptsPanel's module-grouped course map
 * (the frontend spec's "course map: Module 1 -> Lesson 1.1 / 1.2" shape).
 * Derived directly from outline.modules rather than from flattenLessons'
 * flat list, so a module with zero lessons still appears as its own
 * (empty) group instead of silently disappearing.
 */
export function groupLessonsByModule(outline: OutlineVersion): LessonModuleGroup[] {
  const modules = [...outline.modules].sort((a, b) => a.order - b.order);
  return modules.map((module) => ({
    module,
    lessons: [...module.lessons].sort((a, b) => a.order - b.order),
  }));
}
