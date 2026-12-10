import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type * as acp from '@agentclientprotocol/sdk';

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

// ============================================================================
// ACP authentication (sign-in) errors
// ============================================================================

/** ACP JSON-RPC error code reserved for "authentication required". */
export const ACP_AUTH_REQUIRED_CODE = -32000;

/** Error `code` reported to clients when the agent refuses to work until sign-in. */
export const AGENT_AUTH_REQUIRED_CODE = 'agent_auth_required';

/** Sign-in method advertised by an agent, reduced to the fields a client needs. */
export interface AgentAuthMethod {
  id: string;
  name: string;
  description?: string | null;
  type?: string;
}

/**
 * Reduce the agent's ACP `authMethods` to a serializable list.
 *
 * Agents are inconsistent here (some omit `type`, some omit `description`), so
 * every field but `id` is normalized instead of trusted.
 */
export function toAgentAuthMethods(
  methods: acp.AuthMethod[] | null | undefined,
): AgentAuthMethod[] {
  if (!Array.isArray(methods)) {
    return [];
  }
  return methods
    .filter((method): method is acp.AuthMethod =>
      !!method && typeof method.id === 'string' && method.id.length > 0)
    .map((method) => ({
      id: method.id,
      name: typeof method.name === 'string' && method.name ? method.name : method.id,
      description: method.description ?? null,
      ...('type' in method && method.type ? { type: method.type } : {}),
    }));
}

/**
 * Whether an ACP request failed because the user is not signed in.
 *
 * - `-32000` is the protocol's reserved "auth required" code;
 * - agents that lack their own credential layer answer with a generic error and
 *   tag it through `error.data.category = 'auth'` (CodeBuddy does this).
 */
export function isAgentAuthRequired(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const candidate = error as { code?: unknown; data?: { category?: unknown } | null };
  if (candidate.code === ACP_AUTH_REQUIRED_CODE) {
    return true;
  }
  return candidate.data?.category === 'auth';
}

/**
 * Agent refused a request until the user signs in.
 *
 * Carries the sign-in methods the agent advertised during `initialize` so the
 * client can offer the entry point instead of a bare "Authentication required".
 * The raw ACP code/data is intentionally not surfaced: clients key on `code`.
 */
export class AgentAuthRequiredError extends Error {
  readonly code = AGENT_AUTH_REQUIRED_CODE;
  readonly authMethods: AgentAuthMethod[];

  constructor(
    /** Agent label used for log lines (e.g. `agent:<id>`), echoed to clients. */
    readonly agentId: string,
    methods: acp.AuthMethod[] | null | undefined,
    message = 'Authentication required',
  ) {
    super(message);
    this.name = 'AgentAuthRequiredError';
    this.authMethods = toAgentAuthMethods(methods);
  }
}