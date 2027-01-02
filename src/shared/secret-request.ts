/** What the secret card learns after Save or Skip. `gone`: nobody waits for it any more. */
export type SecretAnswer = { ok: true } | { ok: false; error: string; gone?: true };

/** A box for a secret is on screen, or the user types in it. */
export type SecretHeld = "shown" | "typed" | null;
