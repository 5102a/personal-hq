import fs from "node:fs";
import path from "node:path";
import { ReviewEvidenceError } from "../adapters/review.js";

export function checkSourcePath(rel: string) {
  if (!rel || /[\\:\x00-\x1f\x7f\ufffd]/.test(rel) || rel.split("/").some(part =>
    !part || part === "." || part === ".." ||
    /^(?:\.git|\.env(?:\..*)?|\.ssh|\.codex|\.claude|\.software-factory|holdout|private-checks|\.npmrc|.*\.pem)$/i.test(part))) {
    throw new ReviewEvidenceError("unsafe_path");
  }
}

// Git paths are relative to the root. Check each component before opening, then verify the opened object.
export function snapshotFile(root: string, rel: string): { content: string; executable: boolean } | undefined {
  checkSourcePath(rel);
  const base = fs.realpathSync(root);
  let current = base;
  const parts = rel.split("/");
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    const dir = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!dir) return;
    if (!dir.isDirectory()) throw new ReviewEvidenceError("unsafe_path");
  }
  const file = path.join(base, rel);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync(file) !== file) throw new ReviewEvidenceError("unsafe_path");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const actual = fs.fstatSync(fd);
    if (actual.dev !== stat.dev || actual.ino !== stat.ino || actual.nlink !== 1 ||
        actual.size > 8 * 1024 * 1024) throw new ReviewEvidenceError("incomplete_file");
    const data = fs.readFileSync(fd);
    const content = data.toString("utf8");
    if (data.length !== actual.size || data.includes(0) || !Buffer.from(content).equals(data)) {
      throw new ReviewEvidenceError("incomplete_file");
    }
    return { content, executable: !!(actual.mode & 0o111) };
  } finally {
    fs.closeSync(fd);
  }
}
