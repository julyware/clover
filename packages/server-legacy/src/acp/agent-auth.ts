import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const TOKEN_ENV_NAMES = ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'] as const;

/** Environment variable used for the ephemeral Copilot token. */
export const COPILOT_TOKEN_ENV = 'COPILOT_GITHUB_TOKEN';

const GH_TIMEOUT_MS = 5000;

export interface CopilotAuthResult {
  /** Environment that should be passed to the child process. */
  env?: Record<string, string>;
  /** True when an ephemeral token was added. */
  injected: boolean;
  /** Why no token could be resolved (never contains the token itself). */
  error?: string;
}

/** Whether a launch command targets GitHub Copilot. */
export function isGitHubCopilotAgent(command: string, args: string[] = []): boolean {
  const normalized = command.trim().replace(/\\/g, '/');
  const fileName = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase();
  const stem = fileName.replace(/\.(exe|cmd|bat|ps1)$/i, '');
  if (stem === 'copilot' || fileName.includes('github-copilot')) {
    return true;
  }

  return args.some((arg) => {
    const value = arg.trim().toLowerCase();
    return value.startsWith('@github/copilot') || value === 'copilot' || value.startsWith('copilot@');
  });
}

function hasTokenEnv(env: Record<string, string> | undefined): boolean {
  return TOKEN_ENV_NAMES.some((name) => {
    const configured = env?.[name]?.trim();
    if (configured) return true;
    return Boolean(process.env[name]?.trim());
  });
}

/**
 * Add an ephemeral GitHub token for Copilot agents.
 *
 * Copilot resolves GitHub credentials before it can answer ACP's `initialize`;
 * when its own `gh` fallback fails, the process exits and the handshake never
 * completes. Hand the GitHub CLI token to the child through
 * `COPILOT_GITHUB_TOKEN` instead. Nothing is persisted and explicitly
 * configured tokens are left untouched.
 */
export async function withCopilotToken(
  command: string,
  args: string[] | undefined,
  env: Record<string, string> | undefined,
  readToken: () => Promise<string> = readGhToken,
): Promise<CopilotAuthResult> {
  if (!isGitHubCopilotAgent(command, args ?? [])) {
    return { env, injected: false };
  }
  if (hasTokenEnv(env)) {
    return { env, injected: false };
  }

  try {
    const token = (await readToken()).trim();
    if (!token) {
      throw new Error('gh auth token returned an empty token');
    }
    return {
      env: { ...(env ?? {}), [COPILOT_TOKEN_ENV]: token },
      injected: true,
    };
  } catch (error) {
    return {
      env,
      injected: false,
      error: (error as Error).message,
    };
  }
}

async function readGhToken(): Promise<string> {
  const { stdout } = await execFileAsync('gh', ['auth', 'token', '--hostname', 'github.com'], {
    timeout: GH_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 64 * 1024,
    encoding: 'utf8',
  });
  return String(stdout);
}