/**
 * Reads the non-httpOnly csrf_token cookie the backend sets on
 * login/register. Deliberately a plain cookie read (no library) - it's one
 * line and pulling in a cookie-parsing dependency for it isn't worth it.
 */
export function getCsrfTokenFromCookie(): string | null {
  const match = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}
