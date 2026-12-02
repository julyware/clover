import { Component, computed, inject, input, output } from '@angular/core';
import type { AcpMessage } from './acp.service';
import { TranslatePipe } from '../i18n/translate.pipe';
import { TranslationService } from '../i18n/translation.service';

export interface PromptTimelineEntry {
  id: string;
  groupIndex: number;
  label: string;
  fullText: string;
}

export interface PromptTimelineGroup {
  type: string;
  messages: Array<Pick<AcpMessage, 'id' | 'content'>>;
}

@Component({
  selector: 'app-acp-prompt-timeline',
  standalone: true,
  imports: [TranslatePipe],
  templateUrl: './acp-prompt-timeline.component.html',
  styleUrls: ['./acp-prompt-timeline.component.css'],
})
export class AcpPromptTimelineComponent {
  readonly groups = input<PromptTimelineGroup[]>([]);
  readonly currentGroupIndex = input(0);
  readonly promptSelected = output<number>();

  private readonly translations = inject(TranslationService);
  readonly translationRevision = this.translations.revision;

  readonly prompts = computed<PromptTimelineEntry[]>(() => {
    this.translationRevision();
    const prompts: PromptTimelineEntry[] = [];

    this.groups().forEach((group, groupIndex) => {
      if (group.type !== 'user') return;

      const message = group.messages[0];
      if (!message) return;

      const fullText = message.content.trim();
      const label = fullText.replace(/\s+/g, ' ')
        || this.translations.translate('acp.chat.promptLabel', { index: prompts.length + 1 });
      prompts.push({ id: message.id, groupIndex, label, fullText });
    });

    return prompts;
  });

  readonly activeIndex = computed(() => {
    const prompts = this.prompts();
    const groupIndex = this.currentGroupIndex();

    for (let i = prompts.length - 1; i >= 0; i--) {
      if (prompts[i].groupIndex <= groupIndex) return i;
    }

    return prompts.length > 0 ? 0 : -1;
  });

  selectPrompt(prompt: PromptTimelineEntry): void {
    this.promptSelected.emit(prompt.groupIndex);
  }
}
