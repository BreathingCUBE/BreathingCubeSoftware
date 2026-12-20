/**
 * Phone numbers for phone sign-in: Firebase wants E.164 (+ country code and
 * digits only). Pure, so it runs in plain Node tests.
 */

/** "+1 (604) 555-0123" -> "+16045550123"; null if it is not a full international number. */
export function normalizePhone(text: string): string | null {
  const t = text.trim();
  if (!t.startsWith('+')) return null;
  const digits = t.slice(1).replace(/[\s().-]/g, '');
  return /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
}
