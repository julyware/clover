import { afterEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { SseAcpClient } from './sse-client.js';
import { AgentAuthRequiredError } from './agent-auth.js';

/**
 * End-to-end check of the observed sign-in state (`authenticated` in the agent
 * snapshot), driven by the mock ACP agent the Rust suite ships:
 * `MOCK_ACP_AUTH=1` makes it advertise sign-in methods and reject session
 * operations while signed out, exactly like CodeBuddy.
 */
const fixture = path.resolve(
  import.meta.dirname,
  '../../../server-rust/tests/fixtures/mock-acp-agent.mjs',
);

const clients: SseAcpClient[] = [];

function mockClient(): SseAcpClient {
  const client = new SseAcpClient('agent:mock', {
    agentCommand: process.execPath,
    agentArgs: [fixture],
    agentEnv: { ...process.env, MOCK_ACP_AUTH: '1' },
  });
  clients.push(client);
  return client;
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.disconnectAndWait()));
});

describe('SseAcpClient sign-in state', () => {
  it('is signed out until the user signs in, then reports it', async () => {
    const client = mockClient();
    await client.connect({});
    expect(client.isConnected()).toBe(true);
    expect(client.getAuthMethods().map(method => method.id)).toEqual(['mock-login']);
    // Advertising sign-in methods does not mean signed in.
    expect(client.isSignedIn).toBe(false);

    const error = await client
      .handleLoadSession('mock-session', { cwd: process.cwd() })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AgentAuthRequiredError);
    expect(client.isSignedIn).toBe(false);

    await client.handleAuthenticate('mock-login');
    expect(client.isSignedIn).toBe(true);

    const loaded = await client.handleLoadSession('mock-session', { cwd: process.cwd() });
    expect(loaded.sessionId).toBe('mock-session');
    expect(client.isSignedIn).toBe(true);
  }, 60_000);
});