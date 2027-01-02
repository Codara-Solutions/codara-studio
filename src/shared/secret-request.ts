/** What the secret card learns after Save or Skip. `gone`: nobody waits for it any more. */
export type SecretAnswer = { ok: true } | { ok: false; error: string; gone?: true };
