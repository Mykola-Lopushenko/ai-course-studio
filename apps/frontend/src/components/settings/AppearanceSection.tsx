import { IconCheckCircle } from "@/components/icons";
import { cn } from "@/lib/utils";
import { useTheme } from "@/theme/useTheme";
import type { Theme } from "@/theme/themeStorage";
import { SettingsSection } from "./SettingsSection";
import { previewStyle } from "./themePreviewTokens";

const OPTIONS: ReadonlyArray<{ value: Theme; title: string; subtitle: string }> = [
  { value: "dark", title: "Deep Ocean", subtitle: "Dark theme" },
  { value: "light", title: "Light", subtitle: "Light theme" },
];

/** Decorative miniature of the app drawn in `theme`'s own tokens, whatever theme the app is in. */
function ThemeMiniPreview({ theme }: { theme: Theme }) {
  return (
    <span
      aria-hidden="true"
      data-preview-theme={theme}
      style={previewStyle(theme)}
      className="pointer-events-none flex aspect-[16/10] select-none overflow-hidden rounded-lg border border-border bg-background text-foreground"
    >
      <span className="flex w-1/4 flex-col gap-1.5 bg-sidebar p-2">
        <span className="h-1.5 w-3/4 rounded-full bg-primary" />
        <span className="h-1.5 w-full rounded-full bg-muted-foreground/40" />
        <span className="h-1.5 w-2/3 rounded-full bg-muted-foreground/40" />
      </span>
      <span className="flex flex-1 flex-col gap-2 p-2.5">
        <span className="h-2 w-1/3 rounded-full bg-foreground/80" />
        <span className="flex flex-1 flex-col gap-1.5 rounded-md border border-border bg-surface p-2">
          <span className="h-1.5 w-1/2 rounded-full bg-foreground/70" />
          <span className="h-1.5 w-full rounded-full bg-muted-foreground/40" />
          <span className="h-1.5 w-4/5 rounded-full bg-muted-foreground/40" />
          <span className="mt-auto flex items-center justify-between">
            <span className="h-2.5 w-1/3 rounded bg-primary" />
            <span className="h-2 w-2 rounded-full bg-glow" />
          </span>
        </span>
      </span>
    </span>
  );
}

/**
 * Theme choice for the existing ThemeProvider (`useTheme`): the same state the
 * header toggle reads and writes, so the two stay in sync, and persistence and
 * cross-tab sync stay in the theme module. Native radio inputs inside a
 * fieldset give the standard group semantics (Tab into the group, arrow keys
 * to change the choice). There is no Save button and no System option.
 */
export function AppearanceSection() {
  const { theme, setTheme } = useTheme();
  return (
    <SettingsSection id="appearance" title="Appearance" description="Choose how the app looks. Your choice is remembered on this device.">
      <fieldset>
        <legend className="sr-only">Choose a theme</legend>
        <div className="grid gap-4 sm:grid-cols-2">
          {OPTIONS.map(({ value, title, subtitle }) => {
            const selected = theme === value;
            return (
              <label key={value} className="relative block cursor-pointer">
                <input
                  type="radio"
                  name="color-theme"
                  value={value}
                  checked={selected}
                  onChange={() => setTheme(value)}
                  className="peer sr-only"
                />
                <span
                  className={cn(
                    "block rounded-xl border-2 p-3 transition-colors duration-fast",
                    "peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-2",
                    selected ? "border-primary bg-selected/40" : "border-border hover:border-border-strong",
                  )}
                >
                  <ThemeMiniPreview theme={value} />
                  <span className="mt-3 flex items-center justify-between gap-3">
                    <span className="min-w-0">
                      <span className="block font-medium">{title}</span>
                      <span className="block text-sm text-muted-foreground">{subtitle}</span>
                    </span>
                    {selected && (
                      <span aria-hidden="true" className="inline-flex shrink-0 items-center gap-1 text-sm font-medium text-primary">
                        <IconCheckCircle className="h-4 w-4" />
                        Selected
                      </span>
                    )}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
    </SettingsSection>
  );
}
