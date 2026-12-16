import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
interface Row { pid: number; parent: number; group: number; birth: string }

// Never inspect arguments or environments. An observed child may start its own session
// and be reparented before the CLI exits, so retain its birth time across samples.
async function snapshot(): Promise<Row[] | undefined> {
  try {
    const { stdout } = await exec("/bin/ps", ["-axo", "pid=,ppid=,pgid=,stat=,lstart="], {
      env: { LC_ALL: "C" }, windowsHide: true, timeout: 1200, maxBuffer: 4 * 1024 * 1024,
    });
    const rows: Row[] = [];
    for (const line of stdout.split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
      if (!match || match[4]!.startsWith("Z")) continue;
      rows.push({ pid: Number(match[1]), parent: Number(match[2]), group: Number(match[3]), birth: match[5]! });
    }
    return rows.length ? rows : undefined;
  } catch { return undefined; }
}

let sampling: Promise<Row[] | undefined> | undefined;
function currentProcesses() {
  return sampling ??= snapshot().finally(() => { sampling = undefined; });
}

export function ownedProcesses(root: number, rows: Row[], previous: Map<number, string>) {
  const members = new Map<number, string>();
  const nestedGroups = new Set<number>();
  const children = new Map<number, Row[]>();
  for (const row of rows) {
    if (row.pid <= 1 || row.pid === process.pid) continue;
    if (row.group === root || previous.get(row.pid) === row.birth) {
      members.set(row.pid, row.birth);
      nestedGroups.add(row.group);
    }
    const siblings = children.get(row.parent) ?? [];
    siblings.push(row);
    children.set(row.parent, siblings);
  }
  for (const row of rows) {
    if (row.pid > 1 && row.pid !== process.pid && nestedGroups.has(row.group)) members.set(row.pid, row.birth);
  }
  for (const pid of members.keys()) {
    for (const child of children.get(pid) ?? []) members.set(child.pid, child.birth);
  }
  return members;
}

function signal(pid: number, sig: NodeJS.Signals | 0) {
  try { process.kill(pid, sig); return true; }
  catch (err) { return (err as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export function guardTree(root: number, onStop: (reason: "process_limit" | "monitor_unavailable") => void, maxProcesses = 64) {
  let members = new Map<number, string>();
  let peak = 1;
  let missed = 0;
  let closed = false;
  let timer: NodeJS.Timeout;
  let pending: Promise<void> | undefined;
  async function monitor() {
    const rows = await currentProcesses();
    missed = rows ? 0 : missed + 1;
    if (rows) {
      members = ownedProcesses(root, rows, members);
      peak = Math.max(peak, members.size);
    }
    if (closed) return;
    if (members.size > maxProcesses) onStop("process_limit");
    else if (missed >= 3) onStop("monitor_unavailable");
    else schedule(members.size > 16 ? 100 : 500);
  }
  function schedule(ms: number) {
    timer = setTimeout(() => { pending = monitor(); }, ms);
    timer.unref();
  }
  schedule(125);

  return async (terminate: boolean) => {
    closed = true;
    clearTimeout(timer);
    await pending;
    let verified = missed === 0;
    if (terminate) {
      // Take a fresh snapshot before killing the leader so detached descendants remain attributable.
      const rows = await snapshot();
      if (rows) members = ownedProcesses(root, rows, members);
      else verified = false;
    }
    peak = Math.max(peak, members.size);
    if (terminate || signal(-root, 0)) signal(-root, "SIGKILL");
    members.delete(root);
    if (members.size || signal(-root, 0)) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const rows = await snapshot();
        if (rows) {
          members = ownedProcesses(root, rows, members);
          if (!members.size) return { processExited: verified, peakProcesses: peak };
          for (const pid of members.keys()) signal(pid, "SIGKILL");
        }
        await delay(40);
      }
      return { processExited: false, peakProcesses: peak };
    }
    return { processExited: verified, peakProcesses: peak };
  };
}
