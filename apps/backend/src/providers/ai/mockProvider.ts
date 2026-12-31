import { GenerationValidationError, type AiProvider, type GenerationInput, type GenerationResult } from "./types";

/**
 * Always-available stand-in used until a real provider is wired up.
 * Returns instantly, makes no network calls, costs nothing, and never
 * calls a real AI API.
 *
 * Deterministic actual-cost behavior: returns 80% of the quote's estimated
 * credits as the actual cost, modeling "a successful generation that came
 * in under budget." This specific ratio is what the Task 3A credit-ledger
 * worked example uses (reserve 100 -> actual cost 80 -> release 20), so
 * tests can assert exact final balances rather than a range. Task 3B's
 * three new stages reuse the same ratio - no differentiated cost model yet
 * (per the approved Task 3B plan's decision 6).
 *
 * Two test-only hooks, both opt-in via the request payload so ordinary use
 * is unaffected:
 *  - payload.forceValidationFailure -> throws GenerationValidationError,
 *    exercising the FAILED_VALIDATION path.
 *  - payload.forceFailure -> throws a plain Error, exercising the FAILED
 *    (generic provider failure) path.
 *
 * Task 3B stage-specific output: deterministic, disclosed placeholder
 * content for "brief_analysis", "research", and "strategy" - no live
 * research/LLM call. Every research "source"/citation this mock produces is
 * synthetic and clearly labeled as such via its URL, never presented as a
 * real retrieval - see research.service.ts's stage handler.
 */
export class MockAiProvider implements AiProvider {
  readonly name = "mock-ai-provider";
  readonly supportsCancellation = false;

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async generate(input: GenerationInput): Promise<GenerationResult> {
    if (input.payload.forceValidationFailure) {
      throw new GenerationValidationError("Mock provider: forced validation failure for testing.");
    }
    if (input.payload.forceFailure) {
      throw new Error("Mock provider: forced failure for testing.");
    }
    // Test-only hooks for Task 3B's output-validation guards (see
    // research.service.ts's handleResearchSuccess and strategy.service.ts's
    // handleStrategySuccess): produce output that *looks* like a real
    // provider response but violates one of those domain invariants, so
    // tests can verify the guard actually rejects it rather than only
    // verifying the mock provider never happens to violate it itself.
    if (input.payload.forceResearchUncitedFactClaim) {
      return {
        output: buildUncitedFactClaimResearchOutput(),
        actualCreditsUsed: Math.round(
          (typeof input.payload.estimatedCredits === "number" ? input.payload.estimatedCredits : 0) * 0.8,
        ),
      };
    }
    if (input.payload.forceStrategySingleOption) {
      return {
        output: buildSingleOptionStrategyOutput(),
        actualCreditsUsed: Math.round(
          (typeof input.payload.estimatedCredits === "number" ? input.payload.estimatedCredits : 0) * 0.8,
        ),
      };
    }
    if (input.payload.forceStrategyDuplicateOptions) {
      return {
        output: buildDuplicateOptionsStrategyOutput(),
        actualCreditsUsed: Math.round(
          (typeof input.payload.estimatedCredits === "number" ? input.payload.estimatedCredits : 0) * 0.8,
        ),
      };
    }
    if (input.payload.forceOutlineNoModules) {
      return {
        output: buildNoModulesOutlineOutput(),
        actualCreditsUsed: Math.round(
          (typeof input.payload.estimatedCredits === "number" ? input.payload.estimatedCredits : 0) * 0.8,
        ),
      };
    }
    if (input.payload.forceOutlineEmptyModuleLessons) {
      return {
        output: buildEmptyModuleLessonsOutlineOutput(),
        actualCreditsUsed: Math.round(
          (typeof input.payload.estimatedCredits === "number" ? input.payload.estimatedCredits : 0) * 0.8,
        ),
      };
    }
    if (input.payload.forceOutlineInvalidTopic) {
      return {
        output: buildInvalidTopicOutlineOutput(),
        actualCreditsUsed: Math.round(
          (typeof input.payload.estimatedCredits === "number" ? input.payload.estimatedCredits : 0) * 0.8,
        ),
      };
    }
    if (input.payload.forceScriptEmptyContent) {
      return {
        output: buildEmptyContentScriptOutput(input.payload),
        actualCreditsUsed: Math.round(
          (typeof input.payload.estimatedCredits === "number" ? input.payload.estimatedCredits : 0) * 0.8,
        ),
      };
    }
    if (input.payload.forceScriptMissingTitle) {
      return {
        output: buildMissingTitleScriptOutput(),
        actualCreditsUsed: Math.round(
          (typeof input.payload.estimatedCredits === "number" ? input.payload.estimatedCredits : 0) * 0.8,
        ),
      };
    }
    // TASK "MAKE SCRIPT SECTIONS THE CANONICAL NARRATION SOURCE", tests
    // H/I/J: a deterministic, distinctly-ordered multi-section output, used
    // to prove scripts.service.ts's handleScriptSuccess (a) joins
    // sections[].content in the SAME order the AI returned them (not
    // re-sorted, not reversed), and (b) computes wordCount/durationSeconds
    // from that exact derived join, not from anything else.
    if (input.payload.forceScriptMultiSectionOrder) {
      return {
        output: buildMultiSectionOrderScriptOutput(),
        actualCreditsUsed: Math.round(
          (typeof input.payload.estimatedCredits === "number" ? input.payload.estimatedCredits : 0) * 0.8,
        ),
      };
    }
    if (input.payload.forceSlidesEmptyDeck) {
      return {
        output: { slides: [] },
        actualCreditsUsed: Math.round(
          (typeof input.payload.estimatedCredits === "number" ? input.payload.estimatedCredits : 0) * 0.8,
        ),
      };
    }
    if (input.payload.forceSlidesMissingMapping) {
      return {
        output: buildMissingMappingSlideDeckOutput(input.payload),
        actualCreditsUsed: Math.round(
          (typeof input.payload.estimatedCredits === "number" ? input.payload.estimatedCredits : 0) * 0.8,
        ),
      };
    }
    if (input.payload.forceSlidesWrongScriptVersion) {
      return {
        output: buildWrongScriptVersionSlideDeckOutput(input.payload),
        actualCreditsUsed: Math.round(
          (typeof input.payload.estimatedCredits === "number" ? input.payload.estimatedCredits : 0) * 0.8,
        ),
      };
    }

    const estimatedCredits =
      typeof input.payload.estimatedCredits === "number" ? input.payload.estimatedCredits : 0;
    const actualCreditsUsed = Math.round(estimatedCredits * 0.8);

    switch (input.stage) {
      case "brief_analysis":
        return {
          output: buildBriefAnalysisOutput(),
          actualCreditsUsed,
        };
      case "research":
        return {
          output: buildResearchOutput(),
          actualCreditsUsed,
        };
      case "strategy":
        return {
          output: buildStrategyOutput(),
          actualCreditsUsed,
        };
      case "outline":
        return {
          output: buildOutlineOutput(),
          actualCreditsUsed,
        };
      case "outline_module":
        return {
          output: buildOutlineModuleRegenOutput(input.payload),
          actualCreditsUsed,
        };
      case "outline_lesson":
        return {
          output: buildOutlineLessonRegenOutput(input.payload),
          actualCreditsUsed,
        };
      case "script":
        return {
          output: buildScriptOutput(input.payload),
          actualCreditsUsed,
        };
      case "script_edit":
        return {
          output: buildScriptEditOutput(input.payload),
          actualCreditsUsed,
        };
      case "learning_outcomes_edit":
        return {
          output: buildLearningOutcomesOutput(input.payload),
          actualCreditsUsed,
        };
      case "slides":
        return {
          output: buildSlideDeckOutput(input.payload),
          actualCreditsUsed,
        };
      default:
        return {
          output: {
            stage: input.stage,
            note: "Deterministic mock output - no real AI provider is called.",
          },
          actualCreditsUsed,
        };
    }
  }
}

function buildBriefAnalysisOutput(): Record<string, unknown> {
  return {
    recommendations: [
      {
        key: "rec-1",
        kind: "missing_information",
        summary: "The intake does not specify a preferred lesson length. Assume 8-12 minutes per lesson?",
        suggestedValueJson: { preferredLessonMinutes: 10 },
      },
      {
        key: "rec-2",
        kind: "recommendation",
        summary: "Consider narrowing the audience description to a single primary persona for sharper positioning.",
        suggestedValueJson: {},
      },
    ],
    clarificationQuestions: [
      {
        question: "Should this course assume learners have any prior experience with the subject?",
        reasonContext: "The intake's audience expertise level was marked 'mixed', which is hard to design a single course around.",
      },
    ],
  };
}

function buildResearchOutput(): Record<string, unknown> {
  return {
    sources: [
      {
        key: "src-1",
        url: "https://example-research.invalid/report-a",
        title: "Illustrative market report A (mock, non-live)",
        publisher: "Mock Research Co.",
      },
      {
        key: "src-2",
        url: "https://example-research.invalid/report-b",
        title: "Illustrative competitor survey B (mock, non-live)",
        publisher: "Mock Research Co.",
      },
    ],
    claims: [
      {
        text: "Illustrative competing courses in this category are commonly priced between $30-$120.",
        type: "fact",
        confidence: "medium",
        citationSourceKeys: ["src-1"],
      },
      {
        text: "There may be an underserved segment for a shorter, project-based version of this course.",
        type: "inference",
        confidence: "low",
        citationSourceKeys: [],
      },
    ],
  };
}

function buildStrategyOutput(): Record<string, unknown> {
  return {
    options: [
      {
        label: "Option A: Fast-track fundamentals",
        content: {
          targetLearner: "Complete beginners who want to get productive quickly",
          promise: "Go from zero to a working project in under a week",
          differentiator: "Compressed, project-first pacing",
          format: "Short video lessons with hands-on checkpoints",
          duration: "3-4 hours total",
          depth: "Introductory",
          pricingHypothesis: "Entry-level pricing to maximize volume",
          assumptions: ["Learners can dedicate at least 30 minutes/day"],
          risks: ["May feel rushed for learners wanting deeper theory"],
        },
      },
      {
        label: "Option B: Comprehensive mastery track",
        content: {
          targetLearner: "Learners who want a thorough, reference-quality treatment",
          promise: "Build a deep, durable understanding, not just surface familiarity",
          differentiator: "Depth and completeness versus faster competing courses",
          format: "Longer modules with theory, examples, and exercises",
          duration: "10-14 hours total",
          depth: "Comprehensive",
          pricingHypothesis: "Premium pricing reflecting depth",
          assumptions: ["Learners are willing to invest more time upfront"],
          risks: ["Longer time-to-value may reduce completion rate"],
        },
      },
    ],
  };
}

/**
 * Deterministic mock output for "outline" (Task 4) - a small, two-module
 * course structure. Every module has at least one lesson and every lesson
 * has a duration, so handleOutlineSuccess's domain-invariant guards
 * (outline.service.ts) pass on ordinary, unforced use.
 */
function buildOutlineOutput(): Record<string, unknown> {
  return {
    title: "Illustrative Course Outline (mock, non-live)",
    summary: "A deterministic, placeholder outline structure - no real AI call.",
    modules: [
      {
        title: "Module 1: Getting Started",
        objective: "Orient the learner and set up any prerequisites.",
        duration: 20,
        lessons: [
          {
            title: "Lesson 1.1: Welcome and course overview",
            objective: "Set expectations for the course.",
            duration: 5,
            // Task 10 (Outline Workspace), decision 3: "Generated outlines
            // should produce Course -> Modules -> Lessons -> Topics."
            topics: [{ title: "What this course covers" }, { title: "How the course is structured" }],
          },
          {
            title: "Lesson 1.2: Environment setup",
            objective: "Get the learner's tools ready.",
            duration: 15,
            topics: [{ title: "Installing required tools" }, { title: "Verifying your setup" }],
          },
        ],
      },
      {
        title: "Module 2: Core Concepts",
        objective: "Build the foundational skills the rest of the course relies on.",
        duration: 30,
        lessons: [
          {
            title: "Lesson 2.1: Key concept walkthrough",
            objective: "Introduce the core idea with an example.",
            duration: 15,
            topics: [{ title: "The core concept, explained" }, { title: "A worked example" }],
          },
          {
            title: "Lesson 2.2: Hands-on practice",
            objective: "Apply the concept in a guided exercise.",
            duration: 15,
            topics: [{ title: "Guided practice exercise" }],
          },
        ],
      },
    ],
  };
}

/**
 * Task 10 (Outline Workspace), decision 8 - deterministic mock output for
 * "outline_module" (targeted module regeneration). Echoes the module's own
 * current title/lessons back from the resolved stageInput
 * (outline.service.ts's buildOutlineModuleInputSnapshot), appending a
 * clearly-labeled "(regenerated)" marker and one placeholder topic per
 * lesson - just enough for a test to assert "this specific module's
 * content changed, and nothing about any other module did." No real AI
 * call is made.
 */
function buildOutlineModuleRegenOutput(payload: Record<string, unknown>): Record<string, unknown> {
  const stageInput = (payload.stageInput as Record<string, unknown> | undefined) ?? {};
  const current = (stageInput.currentModule as Record<string, unknown> | undefined) ?? {};
  const title = typeof current.title === "string" ? current.title : "Untitled Module";
  const lessons = Array.isArray(current.lessons) ? (current.lessons as Record<string, unknown>[]) : [];
  return {
    title: `${title} (regenerated)`,
    objective: typeof current.objective === "string" ? current.objective : undefined,
    duration: typeof current.duration === "number" ? current.duration : undefined,
    lessons:
      lessons.length > 0
        ? lessons.map((l) => ({
            title: typeof l.title === "string" ? l.title : "Untitled Lesson",
            objective: typeof l.objective === "string" ? l.objective : undefined,
            duration: typeof l.duration === "number" ? l.duration : undefined,
            topics: [{ title: "Key idea from the regenerated module" }],
          }))
        : [{ title: "Regenerated lesson", topics: [{ title: "Key idea from the regenerated module" }] }],
  };
}

/**
 * Task 10 (Outline Workspace), decision 8 - deterministic mock output for
 * "outline_lesson" (targeted lesson regeneration). Same approach as
 * buildOutlineModuleRegenOutput above, one level down.
 */
function buildOutlineLessonRegenOutput(payload: Record<string, unknown>): Record<string, unknown> {
  const stageInput = (payload.stageInput as Record<string, unknown> | undefined) ?? {};
  const current = (stageInput.currentLesson as Record<string, unknown> | undefined) ?? {};
  const title = typeof current.title === "string" ? current.title : "Untitled Lesson";
  return {
    title: `${title} (regenerated)`,
    objective: typeof current.objective === "string" ? current.objective : undefined,
    duration: typeof current.duration === "number" ? current.duration : undefined,
    topics: [{ title: "Key idea from the regenerated lesson" }],
  };
}

/**
 * Deterministic mock output for "script" (Task 5) - echoes the requested
 * lesson's own title/objective from the resolved stageInput (see
 * scripts.service.ts's buildScriptInputSnapshot) back as the script's
 * structured content, so a test asserting "the generated script is for the
 * lesson that was requested" has something real to check rather than a
 * generic placeholder unrelated to the request. No real AI call is made;
 * content is clearly a disclosed placeholder, never presented as authored
 * by a human or as verified professional content (Task 5 section 13).
 *
 * TASK "MAKE SCRIPT SECTIONS THE CANONICAL NARRATION SOURCE": this used to
 * also return a standalone `content` field holding `baseParagraphs.join(...)`
 * - the exact same text already present, per-paragraph, in `sections` below.
 * That was a harmless duplication for this deterministic fixture (it never
 * actually caused a real truncation), but it was the same shape the real
 * audited truncation traced to, so it's removed here too: this mock now
 * returns ONLY `sections` (matching scriptAiOutputSchema's new, stricter
 * AI-facing shape - no `content`), exactly like the real provider is now
 * required to. scripts.service.ts's handleScriptSuccess derives the
 * persisted `content` from these sections, so `getRes.body.version.content`
 * in scripts.test.ts resolves to the identical text it always did (these
 * paragraphs, joined the same way) even though it's no longer supplied
 * directly.
 */
function buildScriptOutput(payload: Record<string, unknown>): Record<string, unknown> {
  // The resolved per-stage context (scripts.service.ts's
  // buildScriptInputSnapshot) lives at payload.stageInput, not at the top
  // level of payload - see generation.service.ts's estimateCreditsForStage
  // (costDriversJson = { ...base, stageInput: resolvedStageInput }) and
  // generation.worker.ts's runClaimedJob (payload = { ...job.inputSnapshot,
  // estimatedCredits }, and job.inputSnapshot IS that costDriversJson).
  const stageInput = (payload.stageInput as Record<string, unknown> | undefined) ?? {};
  const lessonTitle = typeof stageInput.lessonTitle === "string" ? stageInput.lessonTitle : "Untitled Lesson";
  const lessonObjective = typeof stageInput.lessonObjective === "string" ? stageInput.lessonObjective : null;
  const instructions = typeof stageInput.instructions === "string" ? stageInput.instructions : null;

  const objectives = lessonObjective ? [lessonObjective] : ["Understand the core idea of this lesson."];
  const baseParagraphs = [
    `Welcome to "${lessonTitle}". In this lesson, we will walk through the key ideas step by step.`,
    "Let's start with a simple example to ground the concept before going further.",
    "Now that we've covered the basics, let's look at how this applies in practice.",
    "To wrap up, let's review what we covered and how it connects to the rest of the course.",
  ];
  if (instructions) {
    baseParagraphs.push(`(Note: this draft was generated with the instruction: "${instructions}".)`);
  }

  const sections = [
    { heading: "Introduction", content: baseParagraphs[0] },
    { heading: "Example", content: baseParagraphs[1] },
    { heading: "Application", content: baseParagraphs[2] },
  ];
  if (baseParagraphs.length > 3) {
    // The optional "instructions" note (if present) stays part of the
    // wrap-up section's own content rather than becoming a 5th section or a
    // separate field - still exactly one narration pass.
    sections.push({ heading: "Wrap-up", content: [baseParagraphs[3], ...baseParagraphs.slice(4)].join("\n\n") });
  }

  return {
    lessonTitle,
    objectives,
    sections,
    sourceReferences: [],
  };
}

/**
 * TASK "AI-ASSISTED SCRIPT EDITING": deterministic mock output for
 * "script_edit" - the ONLY thing it returns is `replacementText` (never
 * the whole script - see scriptEdit.ts's `scriptEditAiOutputSchema`,
 * which this must satisfy). Reads `selectedText`/`command`/`instructions`
 * from the resolved stageInput (scripts.service.ts's
 * `buildScriptEditInputSnapshot`) and appends a short, clearly-disclosed
 * label identifying which action produced it - deterministic and
 * test-friendly, same disclosed-placeholder convention as every other mock
 * output in this file (e.g. buildScriptOutput above).
 */
function buildScriptEditOutput(payload: Record<string, unknown>): Record<string, unknown> {
  const stageInput = (payload.stageInput as Record<string, unknown> | undefined) ?? {};
  const selectedText = typeof stageInput.selectedText === "string" ? stageInput.selectedText : "";
  const command = typeof stageInput.command === "string" ? stageInput.command : "custom";
  const instructions = typeof stageInput.instructions === "string" ? stageInput.instructions : null;

  const labelByCommand: Record<string, string> = {
    make_simpler: "simplified",
    make_more_detailed: "expanded",
    add_example: "with example added",
    shorten: "shortened",
  };
  const label =
    command === "custom"
      ? `revised per instruction: "${instructions ?? ""}"`
      : labelByCommand[command] ?? "revised";

  return { replacementText: `${selectedText} (${label})` };
}

/** UX-3C.5C/5D: deterministic, offline mock output for "learning_outcomes_edit" (the COMPLETE resulting list). Never a real model. */
function buildLearningOutcomesOutput(payload: Record<string, unknown>): Record<string, unknown> {
  const s = (payload.stageInput as Record<string, unknown> | undefined) ?? {};
  const outcomes = Array.isArray(s.outcomes) ? (s.outcomes as unknown[]).map(String) : [];
  const operation = typeof s.operation === "string" ? s.operation : "custom";
  const scope = (s.scope as { kind?: string; index?: number } | undefined) ?? { kind: "all" };
  const label: Record<string, string> = { improve_clarity: "clarified", make_specific: "made specific", make_measurable: "made measurable", custom: "revised" };
  let next: string[];
  if (operation === "suggest_additional") next = [...outcomes, "Apply the course's core ideas to a realistic scenario of the learner's own (suggested)"];
  else if (operation === "remove_overlap") next = outcomes.length > 1 ? outcomes.slice(0, -1) : outcomes;
  else next = outcomes.map((o, i) => (scope.kind === "one" && scope.index !== i ? o : `${o} (${label[operation] ?? "revised"})`));
  return { outcomes: next, rationale: "Offline mock suggestion." };
}

/**
 * Deterministic mock output for "slides" (Task 6) - builds one slide per
 * section of the approved ScriptVersion (plus a leading title slide),
 * mapping each slide back to the exact section it was built from via the
 * resolved stageInput's scriptSections (see slides.service.ts's
 * buildSlideDeckInputSnapshot). No real AI call is made; content is a
 * disclosed, deterministic placeholder - but the mapping it produces is
 * genuinely valid against the approved script, so tests have something
 * real to check rather than a mapping that only looks plausible.
 */
function buildSlideDeckOutput(payload: Record<string, unknown>): Record<string, unknown> {
  const stageInput = (payload.stageInput as Record<string, unknown> | undefined) ?? {};
  const scriptVersionId = typeof stageInput.scriptVersionId === "string" ? stageInput.scriptVersionId : "unknown-script-version";
  const lessonTitle = typeof stageInput.lessonTitle === "string" ? stageInput.lessonTitle : "Untitled Lesson";
  const rawSections = Array.isArray(stageInput.scriptSections)
    ? (stageInput.scriptSections as { id?: string; heading?: string; content?: string }[])
    : [];
  // TASK "KEEP MANUAL SCRIPT EDITS CONSISTENT WITH CANONICAL SCRIPT
  // CONTENT": slides.service.ts's buildSlideDeckInputSnapshot already
  // synthesizes a single real-content fallback section whenever the
  // approved script has no structured sections (e.g. a manually-edited
  // version, which correctly has `sections: []`), so `rawSections` should
  // never actually be empty on the real pipeline. This secondary fallback
  // stays as defense-in-depth for any caller that builds `stageInput`
  // directly rather than through that snapshot - and, like that fix, it
  // now falls back to the REAL `scriptContent` text when available,
  // instead of a hardcoded, unrelated placeholder that would silently
  // ignore the actual edited narration.
  const fallbackContent = typeof stageInput.scriptContent === "string" && stageInput.scriptContent.length > 0
    ? stageInput.scriptContent
    : "This lesson covers the core idea.";
  const sections =
    rawSections.length > 0 ? rawSections : [{ id: "section-1", heading: "Overview", content: fallbackContent }];

  const firstSectionId = typeof sections[0]?.id === "string" ? sections[0].id! : "section-1";
  // Task 7: additive layout/subtitle/visual hints on top of Task 6's
  // already-deterministic slide content - every field below is optional on
  // the shared Slide schema, so this changes nothing about slide count,
  // order, ids, or mappings (Task 6's tests assert exact equality on
  // those). `layout: "title"` on the opening slide and a `visual`
  // placeholder on the first section slide exercise the PptxGenJS
  // renderer's non-default code paths end-to-end without a real AI call.
  const slides: Record<string, unknown>[] = [
    {
      id: "slide-1",
      order: 1,
      title: lessonTitle,
      subtitle: "An AI Course Builder lesson",
      layout: "title",
      bullets: ["Welcome to this lesson.", `What we'll cover: ${lessonTitle}`],
      notes: "Introduce the lesson and set expectations for what's ahead.",
      mapping: {
        scriptVersionId,
        scriptSectionId: firstSectionId,
        excerpt: String(sections[0]?.content ?? "").slice(0, 100),
      },
    },
  ];

  sections.forEach((section, idx) => {
    const heading = typeof section.heading === "string" && section.heading.length > 0 ? section.heading : `Section ${idx + 1}`;
    const bodyText = typeof section.content === "string" ? section.content : "";
    const sectionId = typeof section.id === "string" && section.id.length > 0 ? section.id : `section-${idx + 1}`;
    const isLast = idx === sections.length - 1;
    slides.push({
      id: `slide-${idx + 2}`,
      order: idx + 2,
      title: heading,
      layout: isLast ? "summary" : "title_bullets",
      bullets: [bodyText.length > 0 ? bodyText.slice(0, 120) : `Key point from ${heading}`],
      notes: `Speaker notes drawn from the "${heading}" section of the script.`,
      ...(idx === 0
        ? { visual: { kind: "diagram", description: `Diagram illustrating ${heading}` } }
        : {}),
      mapping: {
        scriptVersionId,
        scriptSectionId: sectionId,
        excerpt: bodyText.slice(0, 100),
      },
    });
  });

  return { slides };
}

// Test-only output builders for the hooks above - deliberately structured
// just like buildResearchOutput/buildStrategyOutput above, but each
// violates exactly one Task 3B/Task 4 domain invariant so
// handleResearchSuccess/handleStrategySuccess/handleOutlineSuccess's guards
// (research.service.ts, strategy.service.ts, outline.service.ts) have
// something real to reject in tests.

function buildUncitedFactClaimResearchOutput(): Record<string, unknown> {
  return {
    sources: [
      {
        key: "src-1",
        url: "https://example-research.invalid/report-a",
        title: "Illustrative market report A (mock, non-live)",
        publisher: "Mock Research Co.",
      },
    ],
    claims: [
      {
        text: "An uncited factual claim that should never be persisted as-is.",
        type: "fact",
        confidence: "medium",
        citationSourceKeys: [], // Violates: fact claims must have >=1 valid citation.
      },
    ],
  };
}

function buildSingleOptionStrategyOutput(): Record<string, unknown> {
  return {
    options: [
      {
        label: "Only option",
        content: {
          targetLearner: "Beginners",
          promise: "Learn the basics",
          differentiator: "Simple",
          format: "Video",
          duration: "2 hours",
          depth: "Introductory",
        },
      },
    ],
  };
}

function buildDuplicateOptionsStrategyOutput(): Record<string, unknown> {
  const sharedContent = {
    targetLearner: "Beginners",
    promise: "Learn the basics",
    differentiator: "Simple",
    format: "Video",
    duration: "2 hours",
    depth: "Introductory",
  };
  return {
    options: [
      { label: "Option A", content: sharedContent },
      // Different label, but identical content - not "genuinely distinct".
      { label: "Option B", content: sharedContent },
    ],
  };
}

function buildNoModulesOutlineOutput(): Record<string, unknown> {
  return {
    title: "An outline with no modules",
    summary: "Violates: a course outline must include at least one module.",
    modules: [], // Violates: handleOutlineSuccess requires >=1 module.
  };
}

function buildEmptyModuleLessonsOutlineOutput(): Record<string, unknown> {
  return {
    title: "An outline with an empty module",
    summary: "Violates: every module must include at least one lesson.",
    modules: [
      {
        title: "Module with no lessons",
        objective: "This module has no lessons.",
        lessons: [], // Violates: handleOutlineSuccess requires >=1 lesson per module.
      },
    ],
  };
}

/**
 * Task 10 (Outline Workspace), decision 16: violates handleOutlineSuccess's
 * topic-validation guard - a topic with an empty/non-string title.
 */
function buildInvalidTopicOutlineOutput(): Record<string, unknown> {
  return {
    title: "An outline with an invalid topic",
    summary: "Violates: every topic must have a non-empty title.",
    modules: [
      {
        title: "Module with an invalid topic",
        lessons: [
          {
            title: "Lesson with an invalid topic",
            topics: [{ title: "" }], // Violates: topic titles must be non-empty.
          },
        ],
      },
    ],
  };
}

/**
 * TASK "MAKE SCRIPT SECTIONS THE CANONICAL NARRATION SOURCE": scriptAiOutputSchema
 * no longer has a standalone `content` field to leave empty - the
 * equivalent "there is no real narration here" violation, under the new
 * sections-only contract, is a section whose own `content` is empty
 * (violates the per-section `scriptAiSectionSchema`'s `content:
 * z.string().min(1)`). Still named/flagged "EmptyContent" (see the
 * `forceScriptEmptyContent` payload flag this responds to, unchanged, so
 * the existing scripts.test.ts fixture/test description needs no rename)
 * because it's testing the same underlying thing: no content was really
 * given to this scripts.test.ts's "rejects script output with empty
 * content" test.
 */
function buildEmptyContentScriptOutput(payload: Record<string, unknown>): Record<string, unknown> {
  const stageInput = (payload.stageInput as Record<string, unknown> | undefined) ?? {};
  const lessonTitle = typeof stageInput.lessonTitle === "string" ? stageInput.lessonTitle : "Untitled Lesson";
  return {
    lessonTitle,
    objectives: ["Placeholder objective"],
    sections: [{ heading: "Introduction", content: "" }], // Violates: scriptAiSectionSchema requires non-empty section content.
  };
}

/**
 * TASK "MAKE SCRIPT SECTIONS THE CANONICAL NARRATION SOURCE", tests H/I/J:
 * three sections with deliberately distinct, order-identifiable content -
 * "First.", "Second.", "Third." - so a test can assert the persisted,
 * derived `content` is exactly `"First.\n\nSecond.\n\nThird."` (order
 * preserved, joined with a blank line), and that wordCount/durationSeconds
 * are computed from that exact 3-word string, not from anything else.
 */
function buildMultiSectionOrderScriptOutput(): Record<string, unknown> {
  return {
    lessonTitle: "Ordering check lesson",
    objectives: ["Check section ordering"],
    sections: [
      { heading: "Alpha", content: "First." },
      { heading: "Beta", content: "Second." },
      { heading: "Gamma", content: "Third." },
    ],
  };
}

/**
 * Violates scriptAiOutputSchema's `lessonTitle: z.string().min(1)`. Carries
 * an otherwise-fully-valid `sections` array (required/non-empty under the
 * new contract) so this fixture isolates the lessonTitle violation alone,
 * rather than ALSO tripping the (different) "sections missing/empty"
 * violation at the same time.
 */
function buildMissingTitleScriptOutput(): Record<string, unknown> {
  return {
    lessonTitle: "", // Violates: scriptAiOutputSchema requires a non-empty lessonTitle.
    objectives: ["Placeholder objective"],
    sections: [{ heading: "Introduction", content: "Some script content that would otherwise be valid." }],
  };
}

/**
 * Violates the Task 6 domain invariant "every slide must have a valid
 * mapping / no orphan slides" - the first slide's `mapping` key is omitted
 * entirely, which also fails slideSchema's own `mapping` requirement.
 */
function buildMissingMappingSlideDeckOutput(payload: Record<string, unknown>): Record<string, unknown> {
  const stageInput = (payload.stageInput as Record<string, unknown> | undefined) ?? {};
  const lessonTitle = typeof stageInput.lessonTitle === "string" ? stageInput.lessonTitle : "Untitled Lesson";
  return {
    slides: [
      {
        id: "slide-1",
        order: 1,
        title: lessonTitle,
        bullets: ["A slide with no mapping at all."],
        // Violates: slideSchema requires `mapping` on every slide.
      },
    ],
  };
}

/**
 * Violates the Task 6 domain invariant "mapping references the correct
 * upstream script" - passes schema validation (scriptVersionId is still a
 * non-empty string) but findInvalidSlideReason (slides.service.ts) must
 * reject it because it doesn't match the job's actual approved
 * scriptVersionId.
 */
function buildWrongScriptVersionSlideDeckOutput(payload: Record<string, unknown>): Record<string, unknown> {
  const stageInput = (payload.stageInput as Record<string, unknown> | undefined) ?? {};
  const lessonTitle = typeof stageInput.lessonTitle === "string" ? stageInput.lessonTitle : "Untitled Lesson";
  return {
    slides: [
      {
        id: "slide-1",
        order: 1,
        title: lessonTitle,
        bullets: ["A slide mapped to the wrong script version."],
        mapping: {
          scriptVersionId: "not-the-approved-script-version",
          scriptSectionId: "section-1",
        },
      },
    ],
  };
}

export const mockAiProvider = new MockAiProvider();
