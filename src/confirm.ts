/**
 * Gate for every tool that changes the signed-in user's account.
 *
 * The schema rejects anything other than `true` before the handler runs. The function is the
 * same check for callers that build the request themselves, and it runs before any network I/O.
 */

import { z } from "zod";

export const confirmArg = z
  .literal(true)
  .describe(
    "Must be exactly true. This tool acts as the signed-in user and changes their account. " +
      "Any other value, or omitting it, does nothing.",
  );

export function requireConfirm(confirm: boolean, action: string): void {
  if (confirm !== true) {
    throw new Error(
      `Refused to ${action}. This acts as the signed-in user. Pass confirm=true to proceed. Nothing was changed.`,
    );
  }
}
