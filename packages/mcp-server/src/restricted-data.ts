/**
 * What an app signed in with OAuth (claude.ai, ChatGPT) may not save as a memory: payment card numbers and
 * credentials. OpenAI's plugin guidelines (4.2b) forbid collecting payment card data and "access credentials and
 * authentication secrets"; Anthropic's directory policy limits collection to what the function needs (1E). The
 * instructions already tell the model not to save them; this refuses them when it does.
 *
 * Only unambiguous shapes are refused, so a note that merely mentions a password is still saved:
 *   - a 13-19 digit number with a card network's prefix that passes the Luhn check;
 *   - a private key block;
 *   - an API key or token in a known vendor format (the list follows the API's log redaction in
 *     src/utils/logRedaction.ts, which this package cannot import).
 */

const TOKEN_PATTERN = new RegExp(
  [
    String.raw`\b(?:sk|pk|rk|ak)_(?:live|test)_[A-Za-z0-9]{20,}`, // PiyAPI and Stripe-style keys
    String.raw`\bpiy_(?:live|test)_[A-Za-z0-9_]{20,}`,
    String.raw`\bpy(?:at|rt|ut|ac|rq|cs)_[A-Za-z0-9_-]{20,}`, // PiyAPI OAuth secrets
    String.raw`\bsk-[A-Za-z0-9_-]{20,}`, // OpenAI, Anthropic, OpenRouter, DeepSeek
    String.raw`\bxai-[A-Za-z0-9]{20,}`,
    String.raw`\b(?:gsk|hf|gh[pousr])_[A-Za-z0-9]{20,}`,
    String.raw`\bgithub_pat_[A-Za-z0-9_]{20,}`,
    String.raw`\bAIza[0-9A-Za-z_-]{30,}`,
    String.raw`\bGOCSPX-[A-Za-z0-9_-]{16,}`,
    String.raw`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`,
    String.raw`\bxox[abposr]-[A-Za-z0-9-]{10,}`,
    String.raw`\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}`,
    String.raw`\bwhsec_[A-Za-z0-9+/=_-]{16,}`,
    String.raw`\brzp_(?:live|test)_[A-Za-z0-9]{10,}`,
    String.raw`\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{10,}`, // JWT
  ].join('|')
);
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
/** 13-19 digits, optionally grouped by single spaces or hyphens. */
const CARD_CANDIDATE = /(?<![\d-])\d(?:[ -]?\d){12,18}(?![\d-])/g;
/** Visa, Mastercard (51-55 and 2221-2720), Amex, Diners, JCB, Discover, UnionPay. */
const CARD_PREFIX = /^(?:4|5[1-5]|2[2-7]|3[47]|3[0689]|6)/;

function luhnValid(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/**
 * The kind of restricted data a text carries, or null.
 * @param text What would be saved
 */
export function restrictedDataKind(text: string): 'payment card number' | 'secret' | null {
  if (PRIVATE_KEY.test(text) || TOKEN_PATTERN.test(text)) {
    return 'secret';
  }
  for (const match of text.matchAll(CARD_CANDIDATE)) {
    const digits = match[0].replace(/[ -]/g, '');
    if (CARD_PREFIX.test(digits) && luhnValid(digits)) {
      return 'payment card number';
    }
  }
  return null;
}
