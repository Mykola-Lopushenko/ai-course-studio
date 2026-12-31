import { IconClock, IconLayers, IconMonitor } from "@/components/icons";
import type { CourseDetail } from "@ai-course-builder/shared";
import { formatLanguage } from "@/components/intake/IntakeReview";

export interface CourseMetaItem {
  icon: typeof IconMonitor;
  label: string;
}

/** Existing course metadata (target platform, TARGET length, language): never generated-media data. */
export function courseMetadata(course: CourseDetail): CourseMetaItem[] {
  return [
    course.destinationPlatform && { icon: IconMonitor, label: course.destinationPlatform.replace(/_/g, " ") },
    course.estimatedLengthHours && { icon: IconClock, label: `${course.estimatedLengthHours}h target length` },
    course.language && { icon: IconLayers, label: formatLanguage(course.language) },
  ].filter(Boolean) as CourseMetaItem[];
}

export function CourseMetaList({ items }: { items: CourseMetaItem[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-x-5 gap-y-2 text-[14px] text-muted-foreground">
      {items.map((item) => (
        <li key={item.label} className="flex items-center gap-2 capitalize">
          <item.icon aria-hidden="true" className="h-4 w-4 shrink-0" />
          {item.label}
        </li>
      ))}
    </ul>
  );
}
