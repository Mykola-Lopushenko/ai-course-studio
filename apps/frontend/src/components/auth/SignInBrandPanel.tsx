import { IconCheckCircle } from "@/components/icons";
import { HeroLightTrails } from "@/components/public/HeroLightTrails";
import { SIGN_IN_BRAND_CONTENT } from "@/components/public/landingContent";

/**
 * The desktop-only branding panel (`lg` and up). It is not a landmark of its
 * own and contains no heading - the page's single h1 is in the sign-in panel -
 * and it makes no product claim beyond the supported workflow. Below `lg` it
 * is not rendered, so the sign-in controls come first on small screens.
 */
export function SignInBrandPanel({ reduceMotion }: { reduceMotion: boolean }) {
  return (
    <div className="relative isolate hidden overflow-hidden border-r border-border-subtle bg-sidebar lg:flex lg:w-1/2 lg:items-center lg:justify-center lg:px-12 xl:px-20">
      <HeroLightTrails animated={!reduceMotion} />
      <div className="w-full max-w-lg py-16">
        <p className="text-sm font-medium tracking-wide text-primary">{SIGN_IN_BRAND_CONTENT.eyebrow}</p>
        <p className="mt-5 text-balance text-4xl font-semibold leading-[1.15] tracking-tight xl:text-5xl">
          {SIGN_IN_BRAND_CONTENT.headline}
        </p>
        <p className="mt-5 text-lg leading-relaxed text-foreground-secondary">{SIGN_IN_BRAND_CONTENT.body}</p>
        <ul className="mt-8 flex flex-col gap-3">
          {SIGN_IN_BRAND_CONTENT.points.map((point) => (
            <li key={point} className="flex items-center gap-3 text-[15px] text-foreground-secondary">
              <IconCheckCircle aria-hidden="true" className="h-5 w-5 shrink-0 text-success" />
              {point}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
