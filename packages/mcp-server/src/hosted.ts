/**
 * Whether other people connect to this process (HTTP), or it runs on its user's own computer (stdio). Advice about
 * environment variables helps the second and means nothing to the first, who cannot see or change them.
 */
let hosted = false;

export function setHosted(value: boolean): void {
  hosted = value;
}

/**
 * The advice for whoever reads the message.
 * @param own For the user of a local server
 * @param others For a caller of a hosted one
 */
export function advice(own: string, others: string): string {
  return hosted ? others : own;
}

export const TRY_LATER = 'PiyAPI did not answer as it should. Try again in a minute.';
