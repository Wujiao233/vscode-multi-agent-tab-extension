import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';

import type { ProcessSnapshot } from './agentCommandDetector.js';

export interface ProcessInspector {
  listDescendantProcesses(rootPid: number): Promise<ProcessSnapshot[]>;
  readProcessCwd(pid: number): Promise<string | undefined>;
}

const execFileAsync = promisify(execFile);

export function createDefaultProcessInspector(): ProcessInspector {
  if (process.platform === 'linux') {
    return new LinuxProcessInspector();
  }
  if (process.platform === 'darwin') {
    return new DarwinProcessInspector();
  }
  return new NoopProcessInspector();
}

class LinuxProcessInspector implements ProcessInspector {
  async listDescendantProcesses(rootPid: number): Promise<ProcessSnapshot[]> {
    const processes = await this.readProcessTable();
    const descendants = collectDescendants(rootPid, processes);
    return Promise.all(descendants.map(async (processInfo) => ({
      pid: processInfo.pid,
      parentPid: processInfo.parentPid,
      commandLine: await this.readCommandLine(processInfo.pid),
      cwd: await this.readProcessCwd(processInfo.pid)
    })));
  }

  async readProcessCwd(pid: number): Promise<string | undefined> {
    try {
      return await fs.readlink(`/proc/${pid}/cwd`);
    } catch {
      return undefined;
    }
  }

  private async readProcessTable(): Promise<ProcessInfo[]> {
    let entries: string[];
    try {
      entries = await fs.readdir('/proc');
    } catch {
      return [];
    }

    const processes = await Promise.all(entries
      .filter((entry) => /^\d+$/.test(entry))
      .map(async (entry) => this.readProcessInfo(Number(entry))));
    return processes.filter((processInfo): processInfo is ProcessInfo => Boolean(processInfo));
  }

  private async readProcessInfo(pid: number): Promise<ProcessInfo | undefined> {
    try {
      const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
      const closingParenIndex = stat.lastIndexOf(')');
      const fields = stat.slice(closingParenIndex + 2).trim().split(/\s+/);
      const parentPid = Number(fields[1]);
      return Number.isFinite(parentPid) ? { pid, parentPid } : undefined;
    } catch {
      return undefined;
    }
  }

  private async readCommandLine(pid: number): Promise<string> {
    try {
      const raw = await fs.readFile(`/proc/${pid}/cmdline`, 'utf8');
      const args = raw.split('\0').filter(Boolean);
      if (args.length > 0) {
        return args.map(shellQuoteIfNeeded).join(' ');
      }
    } catch {
      // Fall through to comm below.
    }

    try {
      return (await fs.readFile(`/proc/${pid}/comm`, 'utf8')).trim();
    } catch {
      return '';
    }
  }
}

class DarwinProcessInspector implements ProcessInspector {
  async listDescendantProcesses(rootPid: number): Promise<ProcessSnapshot[]> {
    const processes = await this.readProcessTable();
    const descendants = collectDescendants(rootPid, processes);
    return Promise.all(descendants.map(async (processInfo) => ({
      pid: processInfo.pid,
      parentPid: processInfo.parentPid,
      commandLine: processInfo.commandLine ?? '',
      cwd: await this.readProcessCwd(processInfo.pid)
    })));
  }

  async readProcessCwd(pid: number): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']);
      return stdout
        .split(/\r?\n/)
        .find((line) => line.startsWith('n'))
        ?.slice(1) || undefined;
    } catch {
      return undefined;
    }
  }

  private async readProcessTable(): Promise<ProcessInfo[]> {
    try {
      const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,ppid=,command=']);
      return stdout
        .split(/\r?\n/)
        .map((line): ProcessInfo | undefined => {
          const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
          if (!match) {
            return undefined;
          }
          return {
            pid: Number(match[1]),
            parentPid: Number(match[2]),
            commandLine: match[3]
          };
        })
        .filter((processInfo): processInfo is ProcessInfo => Boolean(processInfo));
    } catch {
      return [];
    }
  }
}

class NoopProcessInspector implements ProcessInspector {
  async listDescendantProcesses(): Promise<ProcessSnapshot[]> {
    return [];
  }

  async readProcessCwd(): Promise<string | undefined> {
    return undefined;
  }
}

interface ProcessInfo {
  pid: number;
  parentPid: number;
  commandLine?: string;
}

function collectDescendants(rootPid: number, processes: ProcessInfo[]): ProcessInfo[] {
  const childrenByParent = new Map<number, ProcessInfo[]>();
  for (const processInfo of processes) {
    const children = childrenByParent.get(processInfo.parentPid) ?? [];
    children.push(processInfo);
    childrenByParent.set(processInfo.parentPid, children);
  }

  const descendants: ProcessInfo[] = [];
  const queue = [...(childrenByParent.get(rootPid) ?? [])];
  while (queue.length > 0) {
    const next = queue.shift()!;
    descendants.push(next);
    queue.push(...(childrenByParent.get(next.pid) ?? []));
  }
  return descendants;
}

function shellQuoteIfNeeded(value: string): string {
  if (!value || /[\s"'\\]/.test(value)) {
    return `'${value.replaceAll("'", "'\\''")}'`;
  }
  return value;
}
