import {
  ArrowRight,
  Bold,
  ChevronDown,
  ChevronUp,
  CircleCheck,
  Coins,
  Clock,
  Download,
  Ellipsis,
  FileText,
  Heading,
  Italic,
  Layers,
  LayoutDashboard,
  Library,
  List,
  ListOrdered,
  LoaderCircle,
  Link as LucideLink,
  LogOut,
  Menu,
  Mic,
  Minimize2,
  Monitor,
  Moon,
  Package,
  Pencil,
  Plus,
  Presentation,
  RefreshCw,
  Save,
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Trash2,
  TriangleAlert,
  Upload,
  User,
  Users,
  Video,
  Wallet,
  X,
  type LucideProps,
} from "lucide-react";

/**
 * Icon compatibility layer (UX-1C.2). Every `Icon*` export keeps its original
 * name and call signature, so no consumer needs an import change; each one now
 * renders the matching Lucide glyph (named imports only - tree-shakable).
 *
 * Contract preserved from the previous hand-authored set:
 *  - default stroke width 1.75; a consumer `strokeWidth` prop still wins;
 *  - consumer `className` (e.g. `h-4 w-4`) still sizes the icon - CSS beats the
 *    default `width`/`height` attributes Lucide emits (24);
 *  - icons are decorative: Lucide adds `aria-hidden="true"` automatically
 *    unless the consumer passes an accessible name (`aria-label`, `title`...).
 *    Icon-only controls keep their accessible name on the surrounding button.
 *
 * `IconHornet` has no Lucide equivalent and remains the custom SVG below.
 */
export type IconProps = Omit<LucideProps, "ref">;

/** Default stroke width for every icon in this set. */
export const ICON_STROKE_WIDTH = 1.75;

/** Base attributes for the one remaining custom SVG (IconHornet). */
const base = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: ICON_STROKE_WIDTH,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

export function IconSparkles(props: IconProps) {
  return <Sparkles strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconLayers(props: IconProps) {
  return <Layers strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconFileText(props: IconProps) {
  return <FileText strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconLayout(props: IconProps) {
  return <Presentation strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconMic(props: IconProps) {
  return <Mic strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconVideo(props: IconProps) {
  return <Video strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconPackage(props: IconProps) {
  return <Package strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconCheckCircle(props: IconProps) {
  return <CircleCheck strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconSliders(props: IconProps) {
  return <SlidersHorizontal strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconUsers(props: IconProps) {
  return <Users strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconSearch(props: IconProps) {
  return <Search strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconMonitor(props: IconProps) {
  return <Monitor strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconClock(props: IconProps) {
  return <Clock strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconArrowRight(props: IconProps) {
  return <ArrowRight strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconX(props: IconProps) {
  return <X strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconSave(props: IconProps) {
  return <Save strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconDownload(props: IconProps) {
  return <Download strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconLink(props: IconProps) {
  return <LucideLink strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconUpload(props: IconProps) {
  return <Upload strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconTrash(props: IconProps) {
  return <Trash2 strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconEdit(props: IconProps) {
  return <Pencil strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconPlus(props: IconProps) {
  return <Plus strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconAlertTriangle(props: IconProps) {
  return <TriangleAlert strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconRefresh(props: IconProps) {
  return <RefreshCw strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconChevronUp(props: IconProps) {
  return <ChevronUp strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconChevronDown(props: IconProps) {
  return <ChevronDown strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

/**
 * Decorative loading spinner - the consumer applies Tailwind's `animate-spin`
 * utility to rotate it. Communicates "work is happening" only; it is never
 * used to imply a fake completion percentage.
 */
export function IconLoader(props: IconProps) {
  return <LoaderCircle strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconMoreHorizontal(props: IconProps) {
  return <Ellipsis strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconBold(props: IconProps) {
  return <Bold strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconItalic(props: IconProps) {
  return <Italic strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

/** A plain "H" - the application has exactly one generic `heading` block type, not heading levels. */
export function IconHeading(props: IconProps) {
  return <Heading strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconListBulleted(props: IconProps) {
  return <List strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconListNumbered(props: IconProps) {
  return <ListOrdered strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

/** "Compress"/shorten mark - corner arrows pointing inward. */
export function IconCompress(props: IconProps) {
  return <Minimize2 strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

// UX-2B application-shell wrappers (additive; same contract as every icon above).
export function IconDashboard(props: IconProps) {
  return <LayoutDashboard strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconLibrary(props: IconProps) {
  return <Library strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconWallet(props: IconProps) {
  return <Wallet strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconSettings(props: IconProps) {
  return <Settings strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconMenu(props: IconProps) {
  return <Menu strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconSun(props: IconProps) {
  return <Sun strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconMoon(props: IconProps) {
  return <Moon strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconCoins(props: IconProps) {
  return <Coins strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconUser(props: IconProps) {
  return <User strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

export function IconLogOut(props: IconProps) {
  return <LogOut strokeWidth={ICON_STROKE_WIDTH} {...props} />;
}

/**
 * TASK "AI-ASSISTED SCRIPT EDITING - VISUAL REFRESH": a small, sharp mascot
 * mark for the AI Edit feature - a faceted hexagonal body with two banding
 * stripes, a pointed stinger, and two short wing ticks. Deliberately kept to
 * plain geometric paths in this file's existing stroke-icon convention
 * (nothing traced from an illustration or icon pack) so it reads as a
 * minimal product mark, not a cartoon bee - the same restraint every other
 * icon here already uses.
 */
export function IconHornet(props: IconProps) {
  return (
    <svg {...base} {...props}>
      <path d="M12 2.75 15 5.5v2.75L17.75 11 16 13.25v2L18 18l-2.75 2-3.25-1.25L8.75 20 6 18l2-2.75v-2L6.25 11 9 8.25V5.5Z" />
      <path d="M8.25 9.75h7.5M7.5 13h9" />
      <path d="M12 19.75V21.5" />
      <path d="M7.5 7l-3-1M16.5 7l3-1" />
    </svg>
  );
}
