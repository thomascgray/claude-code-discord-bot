/**
 * Where a Discord message/interaction lives, for routing purposes.
 *
 * A thread takes its name, runner, folder and permission policy from its
 * PARENT channel (a thread in #work is #work), never from its own name. It
 * gets its own Claude session, because sessions are keyed by the Discord
 * channel ID and every thread has its own ID.
 */
export interface ChannelInfo {
  /** The channel that decides routing (the parent, for threads). */
  name: string;
  isThread: boolean;
}

export function resolveChannel(channel: any): ChannelInfo {
  if (channel && typeof channel.isThread === "function" && channel.isThread()) {
    const parentName = channel.parent && "name" in channel.parent ? channel.parent.name : undefined;
    return { name: parentName || "default", isThread: true };
  }
  return { name: channel && "name" in channel && channel.name ? channel.name : "default", isThread: false };
}

/** Thread title from a prompt: its first non-empty line, max 90 chars. */
export function threadTitle(prompt: string): string {
  const line = prompt.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).find(Boolean) ?? "";
  if (!line) return "Claude";
  return line.length > 90 ? `${line.slice(0, 89)}…` : line;
}

/**
 * Channels Claude never responds in (nor in their threads): #general, and
 * #notes, which is just a place for Tom to jot things down.
 */
export const QUIET_CHANNELS = ["general", "notes"];

export function isQuietChannel(channelName: string | undefined): boolean {
  return !!channelName && QUIET_CHANNELS.includes(channelName.toLowerCase());
}
