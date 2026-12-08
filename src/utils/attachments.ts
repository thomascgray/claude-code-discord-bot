import * as fs from "fs";
import * as path from "path";

const ATTACHMENTS_DIRNAME = ".attachments";
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function sanitizeFilename(name: string): string {
  // Strip directory separators and null bytes; collapse to safe basename
  const base = name.replace(/[\/\\\0]/g, "_").trim();
  return base.length > 0 ? base : "file";
}

/**
 * Download all attachments from a Discord message into the channel's working
 * directory under .attachments/{messageId}/. Returns the relative paths
 * (relative to workingDir) of the downloaded files.
 */
export async function downloadAttachments(
  message: any,
  workingDir: string
): Promise<string[]> {
  const attachments = message.attachments;
  if (!attachments || attachments.size === 0) return [];

  const targetDir = path.join(workingDir, ATTACHMENTS_DIRNAME, message.id);
  fs.mkdirSync(targetDir, { recursive: true });

  const relativePaths: string[] = [];

  for (const attachment of attachments.values()) {
    const filename = sanitizeFilename(attachment.name || "file");
    const filePath = path.join(targetDir, filename);

    try {
      const response = await fetch(attachment.url);
      if (!response.ok) {
        console.error(
          `Failed to download attachment ${filename}: ${response.status} ${response.statusText}`
        );
        continue;
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      fs.writeFileSync(filePath, buffer);

      const relPath = path.join(ATTACHMENTS_DIRNAME, message.id, filename);
      relativePaths.push(relPath);
      console.log(`Downloaded attachment: ${filePath} (${buffer.length} bytes)`);
    } catch (error) {
      console.error(`Error downloading attachment ${filename}:`, error);
    }
  }

  return relativePaths;
}

/**
 * Sweep all channel working directories under baseFolder and remove
 * .attachments/{messageId}/ subdirectories older than 7 days.
 */
export function cleanupOldAttachments(baseFolder: string): void {
  if (!fs.existsSync(baseFolder)) return;

  const now = Date.now();
  let removed = 0;

  for (const channelName of fs.readdirSync(baseFolder)) {
    const attachmentsDir = path.join(
      baseFolder,
      channelName,
      ATTACHMENTS_DIRNAME
    );
    if (!fs.existsSync(attachmentsDir)) continue;

    for (const messageDir of fs.readdirSync(attachmentsDir)) {
      const fullPath = path.join(attachmentsDir, messageDir);
      try {
        const stats = fs.statSync(fullPath);
        if (!stats.isDirectory()) continue;
        if (now - stats.mtimeMs > MAX_AGE_MS) {
          fs.rmSync(fullPath, { recursive: true, force: true });
          removed++;
          console.log(`Cleaned up old attachment dir: ${fullPath}`);
        }
      } catch (error) {
        console.error(`Error cleaning up ${fullPath}:`, error);
      }
    }
  }

  if (removed > 0) {
    console.log(`Attachment cleanup: removed ${removed} old message dir(s)`);
  }
}
