/*
 * A staff member's number for notices (K-07, N-07). The API stores international digits
 * without "+", and reads "+254..." back as the same number, so the "+" form is both shown
 * and prefilled.
 */

export const phoneText = (digits: string) => `+${digits}`;

/** What to send for what was typed: nothing typed removes the number. */
export const phoneInput = (typed: string): string | null => typed.trim() || null;
