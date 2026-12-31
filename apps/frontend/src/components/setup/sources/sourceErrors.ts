import { ApiError } from "@/lib/api-client";

/**
 * A short, user-facing message for a failed source request. A 4xx `ApiError` carries a message written for the user (for
 * example "Enter a valid URL"), so it is shown; a server error or a network failure is replaced by the fallback so no
 * internal detail reaches the screen.
 */
export function sourceErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.message.trim() !== "") {
    return error.message;
  }
  return fallback;
}
