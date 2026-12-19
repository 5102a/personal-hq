import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";

const TOKEN_PATTERN = /^[a-f0-9]{48}$/i;
const PIPE_PREFIX = "\\\\.\\pipe\\sf-process-instance-";

let ownToken: string | undefined;
let ownServer: net.Server | undefined;
let ownUnavailable = process.platform !== "win32";

function ensureOwnToken(): string | undefined {
  if (process.platform !== "win32" || ownUnavailable) return undefined;
  if (ownToken) return ownToken;
  const token = crypto.randomBytes(24).toString("hex");
  const server = net.createServer((socket) => socket.destroy());
  server.on("error", () => {
    ownUnavailable = true;
    ownToken = undefined;
    if (ownServer === server) ownServer = undefined;
  });
  try {
    server.listen(PIPE_PREFIX + token);
    // Process lifetime, not an open handle: an unref'd pipe still exists while
    // this process is alive and closes as soon as the process exits.
    server.unref();
    ownServer = server;
    ownToken = token;
    return token;
  } catch {
    ownUnavailable = true;
    return undefined;
  }
}

/** Identity of this OS process instance, not reused with its PID. */
export function currentProcessInstanceId(): string | undefined {
  return ensureOwnToken();
}

export function isProcessInstanceToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN_PATTERN.test(value);
}

/**
 * True only when the process instance that minted this token is still alive.
 * On Windows a named pipe is bounded to its owning process, so a later process
 * that reused the PID cannot keep an old owner or lock alive.
 */
export function isProcessInstanceAlive(token: unknown): boolean | undefined {
  if (!isProcessInstanceToken(token)) return undefined;
  if (process.platform !== "win32") return undefined;
  if (token === ownToken) return true;
  try {
    fs.statSync(PIPE_PREFIX + token);
    return true;
  } catch (error) {
    // Only a definitely absent pipe proves the owner instance exited. Any
    // other probe failure remains conservative and treats the instance alive.
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** Owner-lock token written after a PID: <pid>-<uuid>.<instanceId>. */
export function instanceTokenSuffix(token?: string): string {
  return token ? "." + token : "";
}

export function parseLockOwner(raw: string): { pid: number; instanceId?: string } | undefined {
  const match = /^(\d+)-([a-f0-9-]{36})(?:\.([a-f0-9]{48}))?$/i.exec(raw.trim());
  if (!match) return undefined;
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  return { pid, ...(match[3] ? { instanceId: match[3] } : {}) };
}
