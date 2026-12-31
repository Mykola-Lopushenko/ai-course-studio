import { IconMoon, IconSun } from "@/components/icons";
import { useTheme } from "@/theme/useTheme";
import type { Theme } from "@/theme/themeStorage";
import { cn } from "@/lib/utils";

const OPTIONS: ReadonlyArray<{ value: Theme; label: string; Icon: typeof IconSun }> = [
  { value: "dark", label: "Dark theme", Icon: IconMoon },
  { value: "light", label: "Light theme", Icon: IconSun },
];

/**
 * Compact Dark / Light segmented control. It only reads and writes the
 * existing ThemeProvider (`useTheme`); persistence, cross-tab sync and the
 * pre-paint bootstrap all stay in the theme module. Each segment is a button
 * with `aria-pressed` (a two-state group, Tab/Enter/Space operable). Each
 * button itself is 44 x 44 CSS px (`h-11 w-11`), the minimum interaction
 * target; the group chrome around them is only a border and 2px padding.
 */
export function ThemeToggle({ className }: { className?: string }) {
  const { theme, setTheme } = useTheme();
  return (
    <div
      role="group"
      aria-label="Color theme"
      className={cn("inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-border bg-surface p-0.5", className)}
    >
      {OPTIONS.map(({ value, label, Icon }) => {
        const selected = theme === value;
        return (
          <button
            key={value}
            type="button"
            aria-label={label}
            aria-pressed={selected}
            onClick={() => setTheme(value)}
            className={cn(
              "inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md transition-colors duration-fast",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1",
              selected
                ? "bg-selected text-selected-foreground"
                : "text-muted-foreground hover:bg-interactive hover:text-foreground",
            )}
          >
            <Icon className="h-5 w-5" />
          </button>
        );
      })}
    </div>
  );
}
