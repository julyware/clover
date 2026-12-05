import { describe, expect, it } from 'vitest';
import { COPILOT_TOKEN_ENV, isGitHubCopilotAgent, withCopilotToken } from './agent-auth.js';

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