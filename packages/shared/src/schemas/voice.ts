import { z } from "zod";
import { canonicalBriefStatusSchema } from "./canonicalBrief";

/**
 * TASK 14 (Voice Generation). Same StageStatus-derived wire enum every
 * other stage's version row already uses (see slide.ts's
 * slideDeckStatusSchema, which this is modeled on directly) - an
 * AudioVersion's `status` follows the identical NOT_STARTED/IN_REVIEW/
 * APPROVED/STALE/WAIVED lifecycle. Per Decision 6, APPROVED/WAIVED are NOT
 * a generation-readiness gate for anything in Task 14 - they only record
 * that a human reviewed/accepted this version, exactly like every other
 * optional-approval concept in this app.
 */
export const audioVersionStatusSchema = canonicalBriefStatusSchema;
export type AudioVersionStatus = z.infer<typeof audioVersionStatusSchema>;

/**
 * Metadata about this version's generated audio file, if generation has
 * succeeded at least once - null until then. Mirrors slide.ts's
 * slideDeckPptxFileSchema exactly: carries no storageKey (an internal
 * StorageAdapter detail) and no raw bytes - the file itself is retrieved
 * through the dedicated download endpoint, never inlined here.
 */
export const audioVersionFileSchema = z.object({
  artifactId: z.string(),
  mimeType: z.string(),
  size: z.number().int().nonnegative().nullable(),
  durationSeconds: z.number().int().nonnegative().nullable(),
  generatedAt: z.string().datetime(),
});
export type AudioVersionFile = z.infer<typeof audioVersionFileSchema>;

/**
 * Provider-neutral structured voice controls (Decision 4 / Task 14A.1 §9):
 * deliberately a loose, open record rather than a closed schema of named
 * fields (stability/similarity_boost/style/speed/...) - those are
 * ElevenLabs-specific parameter names and must never become part of the
 * generic wire contract. The voice-catalog/capability endpoint
 * (voiceCapabilitySchema below) is what tells the frontend which keys are
 * actually meaningful for the currently-selected provider; this schema
 * only validates "is this a plain object of simple values" so a client
 * can't smuggle something structurally unexpected (e.g. nested objects)
 * into a column that is otherwise opaque JSON.
 */
export const voiceSettingsSchema = z.record(z.union([z.string(), z.number(), z.boolean()])).optional();
export type VoiceSettings = z.infer<typeof voiceSettingsSchema>;

export const audioVersionSchema = z.object({
  id: z.string(),
  lessonId: z.string(),
  courseId: z.string(),
  scriptVersionId: z.string(),
  generationJobId: z.string().nullable(),
  version: z.number().int().positive(),
  voiceId: z.string().nullable(),
  voiceSettings: z.record(z.unknown()).nullable(),
  instructions: z.string().nullable(),
  status: audioVersionStatusSchema,
  audioFile: audioVersionFileSchema.nullable(),
  approvedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type AudioVersion = z.infer<typeof audioVersionSchema>;

/**
 * Starting a voice generation is always scoped to one lesson - the backend
 * resolves the lesson's approved ScriptVersion server-side (Decision 1:
 * "Lesson -> exact approved ScriptVersion -> Voice Generation", never
 * whatever is merely current). `voiceId` is required (the client must pick
 * a voice from the capability catalog before generating); `voiceSettings`
 * and `instructions` are both optional, same convention as every other
 * stage's generate input (script.ts/slide.ts).
 */
export const generateVoiceInputSchema = z.object({
  lessonId: z.string().min(1),
  voiceId: z.string().min(1),
  voiceSettings: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
  instructions: z.string().optional(),
});
export type GenerateVoiceInput = z.infer<typeof generateVoiceInputSchema>;

/**
 * One voice control the currently-selected TTS provider exposes (Decision
 * 4 / Task 14A.1 §9/§11's "capability model" requirement - "the frontend
 * must expose provider capabilities dynamically... never assumed to exist
 * just because the specification mentions it"). `key` is the literal field name this
 * control is stored under in an AudioVersion's `voiceSettings` (e.g.
 * "stability", "speed") - deliberately provider-specific, never
 * normalized into a cross-provider vocabulary. `min`/`max`/`default` are
 * present only for a numeric control; `kind: "boolean"` controls have
 * none.
 */
export const voiceControlSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  kind: z.enum(["number", "boolean"]),
  min: z.number().optional(),
  max: z.number().optional(),
  step: z.number().optional(),
  default: z.union([z.number(), z.boolean()]).optional(),
});
export type VoiceControl = z.infer<typeof voiceControlSchema>;

/**
 * Gender as the TTS provider ITSELF reports it - never inferred from a
 * voice's name/description (Task 14E explicit requirement). ElevenLabs
 * surfaces this (when it knows it at all) as a free-text `labels.gender`
 * string, not a closed enum, and does not guarantee every voice has one -
 * "unspecified" is a real, honest value here, not a loading placeholder.
 */
export const voiceGenderSchema = z.enum(["female", "male", "unspecified"]);
export type VoiceGender = z.infer<typeof voiceGenderSchema>;

/**
 * One selectable voice, as the currently-configured TTS provider actually
 * offers it - never a hardcoded/assumed list (Task 14A.1 §9: "if ElevenLabs
 * provides preview URLs through its voice API, use those rather than
 * generating paid preview audio unnecessarily").
 *
 * Task 14E: expanded from {voiceId, name, previewUrl, language} to carry
 * every piece of metadata ElevenLabs' real voice-catalog response
 * (`GET /v2/voices`) actually exposes, per-voice, so a 20-30+ voice catalog
 * is actually browsable/filterable rather than an undifferentiated list of
 * names. Every field below is OPTIONAL/nullable for a reason: ElevenLabs
 * does not guarantee any of `labels.gender`/`labels.accent`/`category`/
 * `description`/`preview_url` are present on a given voice (confirmed
 * against ElevenLabs' own API reference, not assumed), and this schema
 * must represent "the provider didn't tell us" honestly rather than
 * inventing a value - see `voiceGenderSchema`'s own doc comment.
 *
 * `previewAvailable` is a plain boolean, not a URL: Task 14E's preview
 * endpoint is always the SAME backend route regardless of provider
 * (`GET /api/voice/voices/:voiceId/preview`, see
 * `useVoice.ts`'s `getVoicePreviewUrl`) - never a raw third-party URL
 * threaded through this schema - so the frontend never needs to branch on
 * provider-specific preview-URL shape, and the backend stays free to
 * change HOW it serves a given voice's preview (redirect to ElevenLabs'
 * own `preview_url`, stream a local mock fixture, or report unavailable)
 * without a wire contract change.
 */
export const voiceCatalogEntrySchema = z.object({
  voiceId: z.string().min(1),
  name: z.string().min(1),
  gender: voiceGenderSchema,
  /** Free-text description, if the provider supplies one (ElevenLabs' top-level `description` or `labels.description`). */
  description: z.string().nullable(),
  /** ElevenLabs' `category` (e.g. "premade", "professional", "generated") - opaque to this app, shown as-is if present. */
  category: z.string().nullable(),
  /** ElevenLabs' `labels.accent`, if present - e.g. "american", "british". */
  accent: z.string().nullable(),
  language: z.string().nullable(),
  /** Whether a preview can actually be played for this voice right now - see this schema's own doc comment above. */
  previewAvailable: z.boolean(),
});
export type VoiceCatalogEntry = z.infer<typeof voiceCatalogEntrySchema>;

/**
 * The full capability surface for the currently-configured TTS provider -
 * what voice.controller.ts's catalog endpoint returns. `provider` is
 * included so the frontend never has to assume which provider is active;
 * `controls` is empty for the mock provider (nothing meaningful to tune).
 */
export const voiceCapabilitySchema = z.object({
  provider: z.string(),
  voices: z.array(voiceCatalogEntrySchema),
  controls: z.array(voiceControlSchema),
  outputFormat: z.literal("mp3"),
});
export type VoiceCapability = z.infer<typeof voiceCapabilitySchema>;
