import {
  AfterViewInit,
  Component,
  computed,
  effect,
  ElementRef,
  OnDestroy,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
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

/** Vertical space each dot occupies (matches the CSS flex-basis). */
const DOT_STEP = 18;

@Component({
  selector: 'app-acp-prompt-timeline',
  standalone: true,
  imports: [TranslatePipe],
  templateUrl: './acp-prompt-timeline.component.html',
  styleUrls: ['./acp-prompt-timeline.component.css'],
})
export class AcpPromptTimelineComponent implements AfterViewInit, OnDestroy {
  readonly groups = input<PromptTimelineGroup[]>([]);
  readonly currentGroupIndex = input(0);
  readonly promptSelected = output<number>();

  private readonly host = inject(ElementRef);
  private readonly translations = inject(TranslationService);
  readonly translationRevision = this.translations.revision;

  /** Usable rail height, tracked so the dot count adapts to window resizing. */
  private readonly railHeight = signal(0);
  private resizeObserver?: ResizeObserver;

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

  /** How many dots fit in the visible rail at the current height. */
  readonly visibleCount = computed(() => {
    const total = this.prompts().length;
    const height = this.railHeight();
    if (height <= 0) return total;
    const fit = Math.max(1, Math.floor(height / DOT_STEP));
    return Math.min(fit, total);
  });

  /**
   * First prompt index currently shown in the rail. The window only shifts
   * when the active dot would leave the visible band, so switching prompts
   * moves the highlighted dot within the rail instead of pinning it to center.
   */
  private readonly windowStart = signal(0);

  readonly visiblePrompts = computed(() => {
    const all = this.prompts();
    const count = this.visibleCount();
    if (all.length <= count) {
      return all.map((entry, index) => ({ entry, index }));
    }

    const start = this.windowStart();
    const window: Array<{ entry: PromptTimelineEntry; index: number }> = [];
    for (let k = 0; k < count; k++) {
      const index = start + k;
      if (index >= all.length) break;
      window.push({ entry: all[index], index });
    }
    return window;
  });

  constructor() {
    // Keep the active dot inside the windowed rail with the smallest possible
    // shift, so its position visibly tracks the selection.
    effect(() => {
      const active = this.activeIndex();
      const count = this.visibleCount();
      const total = this.prompts().length;
      if (active < 0 || count <= 0 || total <= count) return;

      const maxStart = total - count;
      let start = this.windowStart();
      if (active < start) {
        start = active;
      } else if (active >= start + count) {
        start = active - count + 1;
      }
      start = Math.max(0, Math.min(start, maxStart));
      if (start !== this.windowStart()) {
        this.windowStart.set(start);
      }
    });
  }

  ngAfterViewInit(): void {
    const el = this.host.nativeElement;
    this.railHeight.set(el.clientHeight);
    if (typeof ResizeObserver === 'undefined') return;

    this.resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        this.railHeight.set(entry.contentRect.height);
      }
    });
    this.resizeObserver.observe(el);
  }

  ngOnDestroy(): void {
    this.resizeObserver?.disconnect();
  }

  selectPrompt(prompt: PromptTimelineEntry): void {
    this.promptSelected.emit(prompt.groupIndex);
  }
}
