import { describe, expect, it } from 'vitest';
import {
  ACP_AUTH_REQUIRED_CODE,
  AGENT_AUTH_REQUIRED_CODE,
  AgentAuthRequiredError,
  COPILOT_TOKEN_ENV,
  isAgentAuthRequired,
  isGitHubCopilotAgent,
  toAgentAuthMethods,
  withCopilotToken,
} from './agent-auth.js';

describe('agent-auth', () => {
  it('detects Copilot launch commands', () => {
    expect(isGitHubCopilotAgent('npx', ['@github/copilot@1.0.121', '--acp'])).toBe(true);
    expect(isGitHubCopilotAgent('copilot', [])).toBe(true);
    expect(isGitHubCopilotAgent('C:\\tools\\copilot.exe', [])).toBe(true);
    expect(isGitHubCopilotAgent('github-copilot-cli', [])).toBe(true);
  });

  it('ignores other agents', () => {
    expect(isGitHubCopilotAgent('opencode', ['acp'])).toBe(false);
    expect(isGitHubCopilotAgent('npx', ['@augmentcode/auggie@0.36.0', '--acp'])).toBe(false);
    expect(isGitHubCopilotAgent('node', ['agent.mjs'])).toBe(false);
  });

  it('does not look up a token when one is already configured', async () => {
    const env = { GH_TOKEN: 'configured' };
    const result = await withCopilotToken('npx', ['@github/copilot@1.0.121', '--acp'], env);
    expect(result.injected).toBe(false);
    expect(result.env).toBe(env);
  });

  it('does not touch non-Copilot agents', async () => {
    const result = await withCopilotToken('opencode', ['acp'], undefined);
    expect(result.injected).toBe(false);
    expect(result.env).toBeUndefined();
  });

  it('injects an ephemeral Copilot-specific token', async () => {
    const result = await withCopilotToken(
      'npx',
      ['@github/copilot@1.0.121', '--acp'],
      { EXISTING: 'value' },
      async () => '  token-value  ',
    );
    expect(result.injected).toBe(true);
    expect(result.env).toEqual({ EXISTING: 'value', [COPILOT_TOKEN_ENV]: 'token-value' });
  });

  it('reports token lookup failures without injecting anything', async () => {
    const result = await withCopilotToken(
      'npx',
      ['@github/copilot@1.0.121', '--acp'],
      undefined,
      async () => {
        throw new Error('gh is not logged in');
      },
    );
    expect(result.injected).toBe(false);
    expect(result.env).toBeUndefined();
    expect(result.error).toContain('gh is not logged in');
  });

  it('uses a Copilot-specific environment variable', () => {
    expect(COPILOT_TOKEN_ENV).toBe('COPILOT_GITHUB_TOKEN');
  });
});
describe('agent-auth (ACP sign-in)', () => {
  it('recognizes the ACP auth-required error code', () => {
    expect(isAgentAuthRequired({ code: ACP_AUTH_REQUIRED_CODE })).toBe(true);
    expect(isAgentAuthRequired(Object.assign(new Error('Authentication required'), {
      code: ACP_AUTH_REQUIRED_CODE,
      data: { category: 'auth' },
    }))).toBe(true);
  });

  it('recognizes agents that only tag the error category', () => {
    // CodeBuddy sends { code: -32000, data: { category: 'auth' } }, but an agent
    // may use its own code as long as the category is set.
    expect(isAgentAuthRequired({ code: -32001, data: { category: 'auth' } })).toBe(true);
  });

  it('ignores unrelated failures', () => {
    expect(isAgentAuthRequired(null)).toBe(false);
    expect(isAgentAuthRequired('Authentication required')).toBe(false);
    expect(isAgentAuthRequired({ code: -32601, data: { method: 'session/list' } })).toBe(false);
    expect(isAgentAuthRequired(new Error('boom'))).toBe(false);
  });

  it('normalizes advertised auth methods for the wire', () => {
    expect(toAgentAuthMethods(null)).toEqual([]);
    expect(toAgentAuthMethods([
      { id: 'external', name: 'Login with Google/Github', description: null },
      // An entry without a name falls back to its id; an entry without an id is dropped.
      { id: 'internal' },
      { name: 'no id' },
    ] as any)).toEqual([
      { id: 'external', name: 'Login with Google/Github', description: null },
      { id: 'internal', name: 'internal', description: null },
    ]);
  });

  it('keeps the terminal type when the agent advertises one', () => {
    expect(toAgentAuthMethods([
      { id: 'term', name: 'Terminal login', type: 'terminal' },
    ] as any)).toEqual([{ id: 'term', name: 'Terminal login', description: null, type: 'terminal' }]);
  });

  it('wraps an auth rejection with the methods to offer', () => {
    const error = new AgentAuthRequiredError('agent:codebuddy-code', [
      { id: 'external', name: 'Login with Google/Github', description: null },
    ]);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('AgentAuthRequiredError');
    expect(error.code).toBe(AGENT_AUTH_REQUIRED_CODE);
    expect(error.agentId).toBe('agent:codebuddy-code');
    expect(error.message).toBe('Authentication required');
    expect(error.authMethods.map(method => method.id)).toEqual(['external']);
  });
});