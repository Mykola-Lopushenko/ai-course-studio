/**
 * Display helpers for the Settings page. They only format values the account
 * already has; they never change, guess or persist a preference.
 */

const ALNUM = /[\p{L}\p{N}]/u;

/** First letter or digit of `text` (code-point safe), upper-cased, or null. */
function leadingCharacter(text: string): string | null {
  for (const char of Array.from(text)) {
    if (ALNUM.test(char)) return char.toLocaleUpperCase();
  }
  return null;
}

/**
 * Decorative avatar initials: the first letter or digit of the first and of
 * the last name word that has one (words with none, such as a lone emoji, are
 * ignored), or the first letter of the email when no name word qualifies.
 * Never empty, so the avatar never renders blank.
 */
export function initialsFor(name: string | null | undefined, email: string): string {
  const candidates = (name ?? "")
    .split(/\s+/)
    .map((word) => leadingCharacter(word))
    .filter((char): char is string => char !== null);
  const first = candidates[0];
  if (first) {
    const last = candidates.length > 1 ? candidates[candidates.length - 1] : null;
    return last ? `${first}${last}` : first;
  }
  return leadingCharacter(email) ?? "?";
}

/**
 * English display name for a locale code (e.g. "en" -> "English"), or null
 * when the code is invalid or the platform cannot name it. Names are always
 * rendered in English so showing a locale never reads as a language change.
 */
export function localeDisplayName(locale: string): string | null {
  try {
    const [canonical] = Intl.getCanonicalLocales(locale);
    if (!canonical) return null;
    const name = new Intl.DisplayNames(["en"], { type: "language" }).of(canonical);
    return name && name !== canonical ? name : null;
  } catch {
    return null;
  }
}

/**
 * Long English name for an IANA time zone (e.g. "Coordinated Universal Time"),
 * or null when the zone is invalid/unsupported. The name reflects the zone as
 * of today (daylight saving aware); the account's zone itself is never altered.
 */
export function timeZoneDisplayName(timeZone: string): string | null {
  try {
    const parts = new Intl.DateTimeFormat("en", { timeZone, timeZoneName: "long" }).formatToParts(new Date());
    const name = parts.find((part) => part.type === "timeZoneName")?.value;
    return name && name !== timeZone ? name : null;
  } catch {
    return null;
  }
}
