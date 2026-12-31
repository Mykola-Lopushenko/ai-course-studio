import type { MotionProps } from "motion/react";
import { IconEdit, IconFileText, IconLayers, IconLayout, IconMic } from "@/components/icons";

/**
 * Public marketing copy and structure (UX-2G). Every statement here is checked
 * against what the product actually does today (see the UX-2G.1 audit):
 * outlines, scripts, AI-assisted script editing and editable PPTX lesson decks
 * exist; narration (MP3) needs a configured provider; there is no video
 * workflow, no complete-course export and no LMS upload, and Slides V2 is not
 * available in production - so none of those are advertised. Keep this file
 * the single place public copy lives, so `landingClaims.test.ts` can inspect it.
 */

export const SECTION_IDS = {
  howItWorks: "how-it-works",
  features: "features",
  pricing: "pricing",
  faq: "faq",
} as const;

export interface PublicNavItem {
  label: string;
  /** A route, optionally with a section hash. Section links always target the landing page. */
  to: string;
}

export const PUBLIC_NAV_ITEMS: readonly PublicNavItem[] = [
  { label: "Home", to: "/" },
  { label: "How it works", to: `/#${SECTION_IDS.howItWorks}` },
  { label: "Features", to: `/#${SECTION_IDS.features}` },
  { label: "Pricing", to: `/#${SECTION_IDS.pricing}` },
  { label: "FAQ", to: `/#${SECTION_IDS.faq}` },
];

export const HERO_CONTENT = {
  eyebrow: "AI course creation studio",
  headline: "Turn your expertise into something extraordinary.",
  body: "Plan your course, develop engaging lessons, and create learning materials — all in one intelligent workspace.",
  secondaryCta: { label: "See how it works", to: `/#${SECTION_IDS.howItWorks}` },
  note: "AI-generated content is a starting point. You review and edit every stage.",
} as const;

export const SHOWCASE_CONTENT = {
  heading: "One workspace, from first idea to lesson materials",
  body: "Follow your course through setup, outline, scripts and slides, reviewing each stage before you move on.",
  caption: "Illustrative workspace preview. A simplified illustration, not a screenshot of the product.",
  rail: [
    { label: "Course setup", status: "done" },
    { label: "Outline", status: "done" },
    { label: "Scripts", status: "current" },
    { label: "Slides", status: "upcoming" },
    { label: "Narration (optional)", status: "upcoming" },
  ],
  scriptTitle: "Lesson script",
  scriptState: "Ready for your review",
  slideTitle: "Editable lesson slide",
} as const;

export const HOW_IT_WORKS_CONTENT = {
  heading: "How it works",
  body: "Four stages, each one reviewed by you before the next begins.",
  steps: [
    {
      title: "Define your course",
      body: "Describe your topic, audience and teaching style, and add source links, notes or files for reference.",
    },
    {
      title: "Build and review your outline",
      body: "Generate a structured outline of modules and lessons, then review and refine it.",
    },
    {
      title: "Generate and refine lesson scripts",
      body: "Draft each lesson script, then edit it by hand or with AI-assisted editing until it sounds right.",
    },
    {
      title: "Create editable slides and optional narration",
      body: "Turn an approved script into an editable slide deck you can download as PPTX, and optionally generate narration where it is enabled.",
    },
  ],
} as const;

export interface PublicFeature {
  title: string;
  body: string;
  Icon: typeof IconLayers;
  tag?: string;
}

export const FEATURES_CONTENT: {
  heading: string;
  body: string;
  features: readonly PublicFeature[];
} = {
  heading: "Built around how courses are made",
  body: "Focused tools for planning, writing and presenting your lessons.",
  features: [
    {
      title: "Course planning and outline",
      body: "Capture your topic, audience and goals, then generate a structured outline to review and refine.",
      Icon: IconLayers,
    },
    {
      title: "Lesson script generation",
      body: "Generate a script for each lesson from your approved outline and your teaching style.",
      Icon: IconFileText,
    },
    {
      title: "AI-assisted script editing",
      body: "Ask AI to refine selected passages of a script, and review each proposed edit before you apply it.",
      Icon: IconEdit,
    },
    {
      title: "Editable lesson presentations",
      body: "Create a slide deck from an approved lesson script, edit its slides, and download the deck as PPTX.",
      Icon: IconLayout,
    },
    {
      title: "Optional research and narration",
      body: "Add market research when it helps. Generate AI narration for a lesson and download it as MP3, where narration is enabled.",
      Icon: IconMic,
      tag: "Optional",
    },
  ],
};

export const PRICING_COPY = {
  heading: "Simple, credit-based pricing",
  body: "Buy credits once and spend them as you generate. These are one-time purchases, not a subscription.",
  oneTime: "One-time purchase",
  topupsHeading: "Need more credits later?",
  topupsBody: "Additional credits are also one-time purchases.",
  note: "Credits are spent when you run a supported generation step. You see an estimate before a supported paid step starts, and the final amount is shown at checkout.",
} as const;

export interface PublicFaqItem {
  question: string;
  answer: string;
}

export const FAQ_CONTENT: { heading: string; items: readonly PublicFaqItem[] } = {
  heading: "Frequently asked questions",
  items: [
    {
      question: "How do credits work?",
      answer:
        "Credits are spent when you run a supported generation step, such as an outline or a lesson script. You buy credits as one-time packs and they are added to your workspace balance.",
    },
    {
      question: "Do I need a subscription?",
      answer: "No. Credit packs are one-time purchases, and there is no recurring charge.",
    },
    {
      question: "How do generation estimates work?",
      answer:
        "Before a supported paid generation step starts, you see an estimated credit cost. Credits are reserved for the job while it runs.",
    },
    {
      question: "Can I review and edit the content?",
      answer: "Yes. You review each generated stage, and you can edit lesson scripts and slides before you use them.",
    },
    {
      question: "What can I download?",
      answer:
        "Downloads are per lesson: slides as a PPTX file and, where narration is enabled, audio as an MP3 file.",
    },
    {
      question: "What happens to my credits if a generation fails?",
      answer: "Credits reserved for a job that fails are released back to your balance.",
    },
    {
      question: "Should I review AI-generated content before publishing it?",
      answer:
        "Yes. AI can make mistakes, so check facts, examples and claims — especially on legal, medical or financial topics — before you publish or teach from your course.",
    },
  ],
};

export const FINAL_CTA_CONTENT = {
  heading: "Ready to build your next course?",
  body: "Start with your idea and develop it one reviewed stage at a time.",
} as const;

export const FOOTER_CONTENT = {
  tagline: "Plan courses, develop lesson scripts, and create learning materials in one AI-assisted workspace.",
} as const;

export const SIGN_IN_BRAND_CONTENT = {
  eyebrow: "AI Course Builder",
  headline: "Great courses start with great ideas.",
  body: "Plan your course, develop your lessons, and create learning materials in one workspace.",
  points: ["Plan and review your outline", "Refine lesson scripts", "Create editable lesson slides"],
} as const;

/**
 * Restrained entrance for secondary sections. Only a small vertical offset is
 * animated and opacity is never touched, so content is visible and readable at
 * every moment. Under reduced motion nothing is animated at all.
 */
export function revealProps(reduceMotion: boolean, delay = 0): MotionProps {
  if (reduceMotion) return {};
  return {
    initial: { y: 12 },
    whileInView: { y: 0 },
    viewport: { once: true, margin: "-60px" },
    transition: { duration: 0.4, delay },
  };
}
