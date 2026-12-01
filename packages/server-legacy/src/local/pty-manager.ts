import { homedir, platform } from 'node:os';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

type NodePty = {
  spawn: (file: string, args: string[], options: {
    name: string;
    cols: number;
    rows: number;
    cwd: string;
    env: Record<string, string>;
  }) => IPty;
};

export interface IPty {
  write(data: string): void;
  kill(signal?: number | string): void;
  onData(callback: (data: string) => void): void;
  onExit(callback: (event: { exitCode: number | null; signal: number | null }) => void): void;
  resize(cols: number, rows: number): void;
}

async function loadNodePty(): Promise<NodePty> {
  const moduleName = 'node-pty';

  if ((globalThis as any)['require']) {
    return (globalThis as any)['require'](moduleName) as NodePty;
  }

  try {
    const req = new Function('return require')();
    return req(moduleName) as NodePty;
  } catch {
    const { createRequire } = await import('node:module');
    // import.meta.url is unavailable in CJS builds; read it indirectly to avoid
    // the tsup CJS warning while keeping ESM behavior intact.
    const moduleUrl = new Function(
      'return typeof import.meta !== "undefined" ? import.meta.url : undefined',
    )();
    const req = createRequire(moduleUrl ?? process.cwd());
    return req(moduleName) as NodePty;
  }
}

export interface PtyInstance {
  pty: IPty;
  id: string;
  createdAt: number;
}

/** Expand a leading `~` to the user's home directory. */
function expandHome(input: string): string {
  if (!input) return input;
  if (input === '~') return homedir();
  if (input.startsWith('~/') || input.startsWith('~\\')) return join(homedir(), input.slice(2));
  return input;
}

export class PtyManager {
  private instances = new Map<string, PtyInstance>();
  private maxInstances: number;
  private idleTimeout: number;

  constructor(maxInstances: number = 10, idleTimeoutMs: number = 30 * 60 * 1000) {
    this.maxInstances = maxInstances;
    this.idleTimeout = idleTimeoutMs;
    this.startIdleCheck();
  }

  async create(cols: number, rows: number, cwd: string): Promise<PtyInstance> {
    if (this.instances.size >= this.maxInstances) {
      throw new Error(`Max PTY instances (${this.maxInstances}) reached`);
    }

    const id = `pty_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const shell = platform() === 'win32' ? 'powershell.exe' : (process.env['SHELL'] || '/bin/bash');

    // A leading `~` addresses the user's home directory, like the ACP routes do.
    const requestedCwd = expandHome(cwd);
    const validCwd = (requestedCwd && existsSync(requestedCwd)) ? requestedCwd : process.cwd();
    const { spawn } = await loadNodePty();

    const pty = spawn(shell, [], {
      name: 'xterm-color',
      cols,
      rows,
      cwd: validCwd,
      env: process.env as Record<string, string>
    });

    const instance: PtyInstance = {
      pty,
      id,
      createdAt: Date.now()
    };

    this.instances.set(id, instance);
    return instance;
  }

  destroy(id: string): boolean {
    const instance = this.instances.get(id);
    if (!instance) return false;

    try {
      instance.pty.kill();
    } catch {
      // PTY may already be dead
    }

    this.instances.delete(id);
    return true;
  }

  getById(id: string): PtyInstance | undefined {
    return this.instances.get(id);
  }

  getAll(): PtyInstance[] {
    return Array.from(this.instances.values());
  }

  private startIdleCheck() {
    const timer = setInterval(() => {
      const now = Date.now();
      for (const [id, instance] of this.instances) {
        if (now - instance.createdAt > this.idleTimeout) {
          this.destroy(id);
        }
      }
    }, 60_000);
    // Library code must not pin the event loop: importing the server (for
    // example during Angular's build-time prerender) should not block exit.
    timer.unref?.();
  }
}
