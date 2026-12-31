import * as React from "react";
import { cn } from "@/lib/utils";

/**
 * Minimal, dependency-free tabs primitive (WAI-ARIA "tabs" pattern, automatic activation).
 *
 * - `TabsList` is the `tablist`; each `TabsTrigger` is a `tab` with a roving tabindex (only the selected tab is in the
 *   Tab order). ArrowLeft / ArrowRight move to the previous / next tab (wrapping), Home / End to the first / last. Focus
 *   and selection move together, which only changes what is shown: it never submits or mutates anything.
 * - `TabsContent` is the `tabpanel`, labelled by its tab. Every panel stays MOUNTED; inactive panels carry the `hidden`
 *   attribute, so they are removed from the accessibility tree and contain no focusable controls, while their local state
 *   (typed text, open disclosures, query data) survives switching tabs. A caller that must not mount a panel's contents
 *   at all (for example behind a prerequisite) simply renders something else inside it.
 */
interface TabsContextValue {
  value: string;
  select: (value: string) => void;
  baseId: string;
}

const TabsContext = React.createContext<TabsContextValue | null>(null);

function useTabsContext(part: string): TabsContextValue {
  const context = React.useContext(TabsContext);
  if (!context) throw new Error(`${part} must be rendered inside <Tabs>`);
  return context;
}

const tabId = (baseId: string, value: string) => `${baseId}-tab-${value}`;
const panelId = (baseId: string, value: string) => `${baseId}-panel-${value}`;

export interface TabsProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "onChange" | "defaultValue"> {
  /** Controlled selected value. */
  value?: string;
  /** Initial value when uncontrolled. */
  defaultValue?: string;
  onValueChange?: (value: string) => void;
}

export function Tabs({ value, defaultValue, onValueChange, className, children, ...props }: TabsProps) {
  const baseId = React.useId();
  const [internal, setInternal] = React.useState(defaultValue ?? "");
  const current = value ?? internal;

  const select = React.useCallback(
    (next: string) => {
      if (value === undefined) setInternal(next);
      onValueChange?.(next);
    },
    [value, onValueChange],
  );

  const context = React.useMemo(() => ({ value: current, select, baseId }), [current, select, baseId]);

  return (
    <TabsContext.Provider value={context}>
      <div className={className} {...props}>
        {children}
      </div>
    </TabsContext.Provider>
  );
}

export function TabsList({ className, onKeyDown, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  const { select } = useTabsContext("TabsList");

  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    onKeyDown?.(event);
    if (event.defaultPrevented) return;
    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]:not([disabled])'));
    const index = tabs.findIndex((tab) => tab === document.activeElement || tab.contains(event.target as Node));
    if (index === -1 || tabs.length === 0) return;

    let nextIndex: number;
    switch (event.key) {
      case "ArrowRight":
        nextIndex = (index + 1) % tabs.length;
        break;
      case "ArrowLeft":
        nextIndex = (index - 1 + tabs.length) % tabs.length;
        break;
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = tabs.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const next = tabs[nextIndex];
    next.focus();
    const nextValue = next.dataset.value;
    if (nextValue !== undefined) select(nextValue);
  }

  return <div role="tablist" className={className} onKeyDown={handleKeyDown} {...props} />;
}

export interface TabsTriggerProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "value"> {
  value: string;
}

export const TabsTrigger = React.forwardRef<HTMLButtonElement, TabsTriggerProps>(
  ({ value, className, onClick, ...props }, ref) => {
    const { value: current, select, baseId } = useTabsContext("TabsTrigger");
    const selected = current === value;
    return (
      <button
        ref={ref}
        type="button"
        role="tab"
        id={tabId(baseId, value)}
        data-value={value}
        aria-selected={selected}
        aria-controls={panelId(baseId, value)}
        tabIndex={selected ? 0 : -1}
        className={className}
        onClick={(event) => {
          onClick?.(event);
          if (!event.defaultPrevented) select(value);
        }}
        {...props}
      />
    );
  },
);
TabsTrigger.displayName = "TabsTrigger";

export interface TabsContentProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "id"> {
  value: string;
}

export function TabsContent({ value, className, children, ...props }: TabsContentProps) {
  const { value: current, baseId } = useTabsContext("TabsContent");
  const selected = current === value;
  return (
    <div
      role="tabpanel"
      id={panelId(baseId, value)}
      aria-labelledby={tabId(baseId, value)}
      hidden={!selected}
      // `[&[hidden]]:hidden` keeps an inactive panel hidden even if a caller adds a display utility (e.g. `flex`) to it.
      className={cn("[&[hidden]]:hidden", className)}
      {...props}
    >
      {children}
    </div>
  );
}
