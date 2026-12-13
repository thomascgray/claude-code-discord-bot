/**
 * Claude's most recent remark per channel (the sentence it wrote just before
 * a tool call). RunOutput records it as the run streams; the permission
 * manager reads it so an approval request can explain what the tool is for.
 * Both run in the bot process, keyed by the channel/thread id.
 *
 * When an approval shows a remark, the run's log is told (`onUsed`) so it can
 * hide its own copy of that text instead of showing it twice.
 */

interface Remark {
  text: string;
  onUsed?: () => void;
}

const remarks = new Map<string, Remark>();

export function setRemark(channelId: string, text: string, onUsed?: () => void): void {
  remarks.set(channelId, { text, onUsed });
}

/** The remark to show in an approval. Calling this marks it as shown. */
export function consumeRemark(channelId: string): string | undefined {
  const r = remarks.get(channelId);
  if (!r) return undefined;
  r.onUsed?.();
  return r.text;
}

export function clearRemark(channelId: string): void {
  remarks.delete(channelId);
}
