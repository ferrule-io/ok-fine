import * as tar from "tar";
import { OkfError } from "../errors.js";

const ALLOWED_ENTRY_TYPES = new Set<string>(["File", "OldFile", "Directory"]);
const LAYOUT_MESSAGE = "archive must contain a single top-level directory, as produced by export";

export async function extractBundleArchive(
  buffer: Buffer,
  destDir: string,
  limits: { maxFileBytes: number; maxArchiveBytes: number },
): Promise<void> {
  // Pass 1: Listing and validation. A throw from onEntry stops the parser at the first violation.
  let entryCount = 0;
  let totalBytes = 0;
  const topDirs = new Set<string>();

  try {
    await tar.list({
      input: buffer,
      onEntry: (entry) => {
        const type = entry.type;
        if (!ALLOWED_ENTRY_TYPES.has(type)) {
          throw new OkfError("invalid_archive", 400, `archive contains unsupported entry type: ${type}`);
        }

        if (entry.path.startsWith("/")) {
          throw new OkfError("invalid_archive", 400, "archive cannot contain absolute paths");
        }

        const segments = entry.path.split("/").filter((s) => s.length > 0);
        const topDir = segments[0];
        if (topDir === undefined) {
          throw new OkfError("invalid_archive", 400, "archive contains empty entry path");
        }

        if (segments.includes("..")) {
          throw new OkfError("invalid_archive", 400, "archive cannot contain path traversal (..) segments");
        }

        if (type !== "Directory" && segments.length < 2) {
          throw new OkfError("archive_layout", 400, LAYOUT_MESSAGE);
        }

        topDirs.add(topDir);
        if (topDirs.size > 1) {
          throw new OkfError("archive_layout", 400, LAYOUT_MESSAGE);
        }

        if (entry.size > limits.maxFileBytes) {
          throw new OkfError(
            "payload_too_large",
            413,
            `archive entry "${entry.path}" exceeds maximum file size (${limits.maxFileBytes} bytes)`,
          );
        }

        totalBytes += entry.size;
        if (totalBytes > 5 * limits.maxArchiveBytes) {
          throw new OkfError(
            "payload_too_large",
            413,
            `uncompressed archive exceeds 5x max archive bytes limit (${5 * limits.maxArchiveBytes} bytes)`,
          );
        }

        entryCount++;
        if (entryCount > 20000) {
          throw new OkfError("payload_too_large", 413, "archive contains more than 20,000 entries");
        }
      },
    });
  } catch (err) {
    if (err instanceof OkfError) {
      throw err;
    }
    throw new OkfError("invalid_archive", 400, `failed to read archive: ${errorMessage(err)}`);
  }

  // Input that is not a tar archive lists no entries.
  if (topDirs.size !== 1) {
    throw new OkfError("archive_layout", 400, LAYOUT_MESSAGE);
  }

  // Pass 2: Extract with strip: 1 and skip dotfiles
  try {
    await tar.extract({
      input: buffer,
      cwd: destDir,
      strip: 1,
      filter: (entryPath) => !entryPath.split("/").some((part) => part.startsWith(".")),
    });
  } catch (err) {
    throw new OkfError("invalid_archive", 400, `failed to extract archive: ${errorMessage(err)}`);
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
