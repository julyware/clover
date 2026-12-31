/** Options for opening an existing session from the host page. */
export interface CloverLoadSessionOptions {
  sessionId: string;
  cwd?: string;
  agentId?: string;
}

/** Controller passed to the host via the `onReady` callback of `Clover(...)`. */
export interface CloverApi {
  loadSession(options: CloverLoadSessionOptions): Promise<void>;
  /** Reset the panel to a fresh conversation state. */
  newConversation(): Promise<void>;
}
