import { Component, inject, signal } from '@angular/core';
import { AcpService } from './acp.service';
import { TranslatePipe } from '../i18n/translate.pipe';
import { TranslationService } from '../i18n/translation.service';
import { recordRecentOpenedSession } from './recent-sessions.util';

/**
 * Agent sign-in prompt (ACP `authenticate`).
 *
 * Renders nothing unless a request was refused with `agent_auth_required`
 * (load / resume / create) or a prompt hit an expired login. Both dock modes
 * embed it: `agent-first` inside the ACP panel, `content-first` above the chat
 * overlay — the markup and the handling live here so the two stay identical.
 *
 * The agent drives the interactive part itself (browser / device code); once it
 * resolves, {@link AcpService.authenticateAgent} replays the blocked request, so
 * the session opens without the user having to re-select it.
 */
@Component({
  selector: 'app-acp-auth-prompt',
  standalone: true,
  imports: [TranslatePipe],
  templateUrl: './acp-auth-prompt.component.html',
  styleUrls: ['./acp-auth-prompt.component.css'],
})
export class AcpAuthPromptComponent {
  protected readonly acpService = inject(AcpService);
  private readonly translations = inject(TranslationService);
  protected readonly translationRevisionSignal = this.translations.revision;

  /** Last sign-in failure, shown under the method buttons. */
  protected readonly error = signal<string | null>(null);

  /** Display name of the agent that needs the sign-in (falls back to its id). */
  protected agentName(agentId: string): string {
    return this.acpService.findInstalledAgent(agentId)?.name || agentId || 'Agent';
  }

  /** Complete the pending sign-in; the service replays the request it blocked. */
  protected async signInAgent(methodId: string): Promise<void> {
    if (this.acpService.authenticating()) return;
    this.error.set(null);

    try {
      await this.acpService.authenticateAgent(methodId);
      // The replay runs inside the service, so the selection normally persisted
      // by the component-level loaders is written here instead.
      const state = this.acpService.sessionState();
      if (state.sessionId && state.isConnected) {
        await this.acpService.saveSelectedSessionId(state.sessionId);
        recordRecentOpenedSession(state.sessionId);
      }
    } catch (error: any) {
      console.error('[ACP] Agent sign-in failed:', error);
      const detail = error?.message || this.translations.translate('workspace.agent.unknownError');
      // Still pending → the handshake failed. Otherwise the handshake worked and
      // the replayed request failed for another reason: report that message as-is.
      this.error.set(
        this.acpService.authRequired()
          ? this.translations.translate('workspace.agent.agentAuthFailed', { detail })
          : detail,
      );
    }
  }

  /** Dismiss the prompt without signing in (the blocked request is dropped). */
  protected dismiss(): void {
    this.error.set(null);
    this.acpService.dismissAgentAuth();
  }
}