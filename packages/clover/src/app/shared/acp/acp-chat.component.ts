import { Component, inject, ViewChild, ElementRef, computed, afterNextRender, effect, untracked, OnDestroy, signal, Input, output, WritableSignal, input, HostListener, TemplateRef, ViewContainerRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Overlay, OverlayRef } from '@angular/cdk/overlay';
import { TemplatePortal } from '@angular/cdk/portal';
import { AcpService, AcpMessage } from './acp.service';
import { AcpPromptTimelineComponent } from './acp-prompt-timeline.component';
import { AcpPlanComponent } from './acp-plan.component';
import { AcpQuestionComponent, QuestionItem } from './acp-question.component';
import { EditDiffPipe, ReadInfoPipe, ParseDiffPipe, FormatMessagePipe, ResourceNamePipe, CompletedCountPipe, FileDiffViewPipe, RagResultPipe, GrepInfoPipe, GlobInfoPipe, ExecuteInfoPipe, isExecuteToolCall, buildChangedFiles, extractRagResult, resolveEditFilePath, type ChangedFile, type GrepInfo, type GlobInfo } from './tool-call-info.pipe';
import { RagResultComponent } from './rag-result.component';
import { CopyCodeButtonDirective } from './copy-code-button.directive';
import { ExternalLinksDirective } from './external-links.directive';
import { A2uiJsonRendererComponent } from './a2ui-json-renderer.component';
import { ScrollingModule, VIRTUAL_SCROLL_STRATEGY } from '@angular/cdk/scrolling';
import { DynamicVirtualScrollStrategy, DYNAMIC_VIRTUAL_SCROLL_STRATEGY_PROVIDER } from './dynamic-virtual-scroll.strategy';
import type { ContentBlock, ImageContent, AudioContent, EmbeddedResource } from './acp.model';
import { TranslatePipe } from '../i18n/translate.pipe';
import { TranslationService } from '../i18n/translation.service';

export interface MessageGroup {
  type: 'user' | 'assistant' | 'intermediate' | 'error' | 'interrupted' | 'compact-complete';
  messages: AcpMessage[];
  isNew?: boolean;
  id?: string;
}

/** Distance (px) from the bottom under which the overflow button is hidden. */
const NEAR_BOTTOM_PX = 100;

/** Distance (px) under which the viewport re-engages "follow the bottom". */
const PIN_ENGAGE_PX = 8;

/** How long a scroll gesture keeps counting as "the user is scrolling". */
const USER_SCROLL_WINDOW_MS = 250;

/** Reveal the transcript even if the strategy never reports a stable pass. */
const SETTLE_FALLBACK_MS = 400;

/** 聊天尾部缓存的防抖时间：流式输出/尺寸变化时合并成一次写入。 */
const VIEWPORT_CACHE_DEBOUNCE_MS = 400;

/** 缓存底部切片时额外多带前面一个分组。 */
const VIEWPORT_CACHE_EXTRA_GROUPS = 1;

@Component({
  selector: 'app-acp-chat',
  standalone: true,
  imports: [CommonModule, ScrollingModule, AcpPromptTimelineComponent, AcpPlanComponent, AcpQuestionComponent, EditDiffPipe, ReadInfoPipe, ParseDiffPipe, FormatMessagePipe, ResourceNamePipe, CompletedCountPipe, FileDiffViewPipe, RagResultPipe, GrepInfoPipe, GlobInfoPipe, ExecuteInfoPipe, RagResultComponent, CopyCodeButtonDirective, ExternalLinksDirective, A2uiJsonRendererComponent, TranslatePipe],
  providers: [DYNAMIC_VIRTUAL_SCROLL_STRATEGY_PROVIDER],
  templateUrl: './acp-chat.component.html',
  styleUrls: ['./acp-chat.component.css']
})
export class AcpChatComponent implements OnDestroy {
  @ViewChild('messagesContainer', { read: ElementRef }) private messagesContainer?: ElementRef<HTMLElement>;
  @ViewChild('imageLightboxOverlay') private imageLightboxOverlay?: TemplateRef<unknown>;

  private readonly overlay = inject(Overlay);
  private readonly viewContainerRef = inject(ViewContainerRef);
  private imageLightboxRef: OverlayRef | null = null;

  /**
   * Data URL of the content-block image maximised in the lightbox; null when
   * the lightbox is closed.
   */
  readonly zoomedImage = signal<string | null>(null);

  /**
   * Read-only rendering (collaboration session detail panel): hides the
   * interactive question panel so a historical session's unanswered questions
   * cannot be submitted to the agent from a viewer.
   */
  readonly readOnly = input(false, { alias: 'readonly' });

  themeApply = output<Record<string, any>>();

  protected acpService = inject(AcpService);
  private readonly translations = inject(TranslationService);
  protected readonly translationRevisionSignal = this.translations.revision;

  /**
   * The virtual scroll strategy owns the viewport position: this component only
   * expresses intent ("follow the bottom" / "let the user scroll"), never
   * computes a scroll target itself. Two writers on `scrollTop` (a smooth
   * `scrollTo` here and an instant correction inside the strategy) is what made
   * streaming and history loads shake.
   */
  private readonly scrollStrategy = inject(VIRTUAL_SCROLL_STRATEGY) as unknown as DynamicVirtualScrollStrategy;

  isNearBottom = signal(true);

  /**
   * True while a freshly loaded transcript is measured behind the loading
   * layer. The list is revealed only once the strategy has parked it on the
   * real bottom, so no intermediate scroll position is ever painted.
   */
  readonly settling = signal(false);

  private lastUserScrollAt = 0;
  /**
   * Window during which scroll events produced by our own "jump to bottom"
   * animation must not be mistaken for the user scrolling away.
   */
  private ignoreUserScrollUntil = 0;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private realignFrame: number | null = null;

  /**
   * Tool detail panels (edit diff / read info) the user expanded, keyed by tool
   * call. Only expanded entries are stored: every panel defaults to collapsed.
   */
  private readonly expandedToolDetails = signal<ReadonlySet<string>>(new Set());

  /**
   * Intermediate sections that are open. History defaults to collapsed; the round
   * currently streaming is opened automatically and stays open after it finishes.
   * Reset whenever the bound session changes (load/resume).
   */
  private readonly expandedSections = signal<ReadonlySet<string>>(new Set());

  /** Session the section state belongs to; used to avoid resetting on every sessionState update. */
  private sectionSessionId: string | null = null;

  /** Execute tool calls whose shell body is expanded. Collapsed by default. */
  private readonly expandedShells = signal<ReadonlySet<string>>(new Set());

  readonly activeTodosMessages = computed(() => this.acpService.activeTodosMessages());

  readonly activeQuestionsMessages = computed(() => this.acpService.activeQuestionsMessages());

  /** Per-assistant-message file changes, aggregated per finished round. */
  readonly changedFilesMap = computed<Map<string, ChangedFile[]>>(() => {
    const messages = this.acpService.messages();
    const cwd = this.acpService.sessionState().cwd || this.acpService.selectedProjectPath() || undefined;
    return buildChangedFiles(messages, cwd);
  });

  /** Files changed before the given assistant message (null when there are none). */
  changedFilesFor(message: AcpMessage): ChangedFile[] | null {
    return this.changedFilesMap().get(message.id) ?? null;
  }

  totalAdditions(files: ChangedFile[]): number {
    return files.reduce((sum, f) => sum + f.additions, 0);
  }

  totalDeletions(files: ChangedFile[]): number {
    return files.reduce((sum, f) => sum + f.deletions, 0);
  }

  formatUsageTokens(value: number): string {
    return this.translations.translate('workspace.overview.tokensValue', {
      count: new Intl.NumberFormat().format(value),
    });
  }

  /** Display path shown in the header of an edit tool call's diff panel. */
  editFilePath(message: AcpMessage): string {
    const cwd = this.acpService.sessionState().cwd || this.acpService.selectedProjectPath() || undefined;
    return resolveEditFilePath(message, cwd);
  }

  private expandedFileChanges = new Set<string>();

  isFileExpanded(messageId: string, fileKey: string): boolean {
    return this.expandedFileChanges.has(`${messageId}::${fileKey}`);
  }

  toggleFileChange(messageId: string, fileKey: string): void {
    const key = `${messageId}::${fileKey}`;
    if (this.expandedFileChanges.has(key)) {
      this.expandedFileChanges.delete(key);
    } else {
      this.expandedFileChanges.add(key);
    }
  }

  todosCollapsed = false;

  /** Grouped messages for rendering - recomputes only when messages or processing state changes. */
  readonly groupedMessages = computed<MessageGroup[]>(() => {
    if (this.acpService.isReplayingHistory()) return [];
    const messages = this.acpService.messages();
    const processing = this.acpService.isCurrentSessionProcessing();

    // The grouping itself must not depend on the processing flag: splitting the
    // live round into one group per message (the old behaviour) made the row
    // count collapse when the round ended, which invalidated every measured
    // height and threw the viewport to the top of the conversation.
    // A round is always grouped the same way; `isNew` only marks the rows that
    // belong to the round currently streaming so they render expanded.
    const turnOpen = processing || this.acpService.loadingSessionId() !== null;
    const groups = this.groupMessages(messages, { openTail: turnOpen });
    const sessionId = this.acpService.sessionState().sessionId;
    const compactMarkers = this.acpService.compactCompletedMarkers()
      .filter(marker => marker.sessionId === sessionId);
    for (const marker of compactMarkers) {
      const groupIndex = groups.findIndex(group =>
        group.messages.some(message => message.id === marker.afterMessageId)
      );
      if (groupIndex >= 0) {
        groups.splice(groupIndex + 1, 0, {
          type: 'compact-complete',
          messages: [],
          id: `compact-complete-${marker.afterMessageId}`,
        });
      }
    }

    if (processing) {
      let tailStart = 0;
      for (let i = groups.length - 1; i >= 0; i--) {
        if (groups[i].type === 'user') {
          tailStart = i + 1;
          break;
        }
      }
      for (let i = tailStart; i < groups.length; i++) {
        groups[i].isNew = true;
      }
    }

    return groups;
  });

  /**
   * 目标会话（启动预测 / 正在加载 / 当前已绑定）的单槽缓存尾部；会话对不上就不显示。
   * 单槽只保留最近渲染的会话，切换会话后旧缓存自然不匹配，等新会话渲染完成覆盖写入。
   */
  private readonly cachedViewportGroups = computed<MessageGroup[] | null>(() => {
    const cache = this.acpService.chatViewportCache();
    if (!cache || cache.groups.length === 0) return null;
    const targetSessionId = this.acpService.loadingSessionId()
      ?? this.acpService.sessionState().sessionId
      ?? this.acpService.restoredSessionId();
    if (!targetSessionId || cache.sessionId !== targetSessionId) return null;
    return cache.groups;
  });

  /** 模板实际渲染的分组：真实数据就绪用 live，否则后台加载期间用缓存的底部切片。 */
  readonly displayedGroups = computed<MessageGroup[]>(() => {
    const live = this.groupedMessages();
    if (live.length > 0) return live;
    return this.cachedViewportGroups() ?? [];
  });

  /** 当前屏幕上的分组是否来自缓存（真实数据还没到）。 */
  readonly usingCachedViewport = computed(() =>
    this.groupedMessages().length === 0 && this.cachedViewportGroups() !== null,
  );

  readonly currentGroupIndex = signal(0);

  private cacheWriteTimer: ReturnType<typeof setTimeout> | null = null;

  // A programmatic jump (prompt timeline click) must keep the selected prompt
  // highlighted until the user actually scrolls. Without this lock the smooth
  // scroll animates the active index across neighbours, and a jump to a prompt
  // near the bottom clamps short of its top, leaving an adjacent entry active.
  private jumping = false;
  private jumpTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    afterNextRender(() => {
      // A restored view that is already interactive (no replay in flight), or a
      // first frame restored from the cached tail, starts parked on the bottom.
      if (!this.acpService.isReplayingHistory() && this.displayedGroups().length > 0) {
        this.scrollStrategy.setPinned(true);
        this.scrollStrategy.scrollToBottomNow('auto');
        this.updateCurrentGroupIndex();
        this.schedulePostRevealRealign();
      }
    });

    // History replay ends: the whole transcript is published at once, so every
    // row is unmeasured. Stay behind the loading layer until the tail has been
    // measured and the viewport is parked on the real bottom — unless the
    // cached tail was already on screen, in which case the live data swaps in
    // silently (no loading layer, no first-paint flash).
    effect(() => {
      if (this.acpService.isReplayingHistory()) return;
      const messageCount = untracked(() => this.acpService.messages().length);
      if (messageCount === 0) {
        // 真实数据加载完成却没有任何消息（会话被清空/不存在）：缓存的旧尾部不能一直挂着。
        const sessionId = untracked(() => this.acpService.sessionState().sessionId);
        if (sessionId) this.acpService.deleteChatViewportCacheForSession(sessionId);
        return;
      }
      const cached = untracked(() => this.acpService.chatViewportCache());
      const sessionId = untracked(() => this.acpService.sessionState().sessionId);
      const fromCached = !!cached && !!sessionId
        && cached.sessionId === sessionId && cached.groups.length > 0;
      this.settleAfterLoad(fromCached);
    });

    // 加载/切换会话后，所有展开状态回到默认（收起）。
    effect(() => {
      const sessionId = this.acpService.sessionState().sessionId;
      if (sessionId === this.sectionSessionId) return;
      this.sectionSessionId = sessionId;
      this.currentGroupIndex.set(0);
      this.expandedSections.set(new Set());
      this.expandedToolDetails.set(new Set());
      this.expandedShells.set(new Set());
      // 正在展示的缓存尾部本来就属于这个会话：保留已测高度，启动阶段不再按估值重排。
      if (!untracked(() => this.usingCachedViewport())) {
        // Rows of the previous conversation must not be reused as measurements.
        this.scrollStrategy.reset();
      }
      this.scrollStrategy.setPinned(true);
    });

    // 当前会话实时渲染稳定后防抖写入单槽缓存；数据、容器/视口尺寸、已渲染范围
    // 变化都会触发重算（strategy 的 renderVersion 覆盖测量/尺寸/贴底窗口变化）。
    effect(() => {
      const groups = this.groupedMessages();
      const sessionId = this.acpService.sessionState().sessionId;
      const replaying = this.acpService.isReplayingHistory();
      this.scrollStrategy.renderVersion();
      if (replaying || !sessionId || groups.length === 0) return;
      this.scheduleViewportCacheWrite();
    });

    // 正在流式输出的这一轮保持展开；结束后这些 key 留在集合里，步骤不会突然收起。
    effect(() => {
      if (!this.acpService.isCurrentSessionProcessing()) return;
      const liveKeys = this.groupedMessages()
        .filter(group => group.type === 'intermediate' && group.isNew)
        .map(group => this.sectionKey(group))
        .filter(key => !!key);
      if (liveKeys.length === 0) return;
      this.expandedSections.update(prev => {
        const missing = liveKeys.filter(key => !prev.has(key));
        if (missing.length === 0) return prev;
        return new Set([...prev, ...missing]);
      });
    });

    // Content-block image lightbox: attach/detach a body-level overlay so the
    // zoom view escapes the virtual scroll wrapper (which carries an inline
    // transform and would otherwise become its containing block).
    effect(() => {
      if (this.zoomedImage()) {
        this.openImageLightbox();
      } else {
        this.closeImageLightbox();
      }
    });
  }

  ngOnDestroy(): void {
    if (this.settleTimer !== null) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
    if (this.cacheWriteTimer !== null) {
      clearTimeout(this.cacheWriteTimer);
      this.cacheWriteTimer = null;
    }
    if (this.realignFrame !== null) {
      cancelAnimationFrame(this.realignFrame);
      this.realignFrame = null;
    }
    this.imageLightboxRef?.dispose();
    this.imageLightboxRef = null;
  }

  /** Opens the image lightbox for a content-block image (data URL). */
  openImagePreview(src: string): void {
    if (!src) return;
    this.zoomedImage.set(src);
  }

  closeImagePreview(): void {
    this.zoomedImage.set(null);
  }

  @HostListener('document:keydown.escape')
  onEscapeImagePreview(): void {
    this.closeImagePreview();
  }

  private openImageLightbox(): void {
    if (!this.imageLightboxRef) {
      this.imageLightboxRef = this.overlay.create({
        scrollStrategy: this.overlay.scrollStrategies.block(),
        disposeOnNavigation: true,
      });
    }
    if (!this.imageLightboxRef.hasAttached() && this.imageLightboxOverlay) {
      this.imageLightboxRef.attach(
        new TemplatePortal(this.imageLightboxOverlay, this.viewContainerRef),
      );
    }
  }

  private closeImageLightbox(): void {
    this.imageLightboxRef?.detach();
  }

  toggleTodosCollapse(): void {
    this.todosCollapsed = !this.todosCollapsed;
  }

  private sectionKey(group: MessageGroup): string {
    return group.messages[0]?.id ?? '';
  }

  isIntermediateSectionCollapsed(group: MessageGroup): boolean {
    // 新消息（processing 开始后）默认展开，历史步骤默认收起。
    if (group.isNew) return false;
    return !this.expandedSections().has(this.sectionKey(group));
  }

  toggleIntermediateSection(group: MessageGroup): void {
    const key = this.sectionKey(group);
    if (!key) return;
    this.expandedSections.update(prev => {
      const next = new Set(prev);
      if (!next.delete(key)) {
        next.add(key);
      }
      return next;
    });
  }

  /** Expanded detail panel key for a tool call (diff / read info / RAG result). */
  private detailKey(message: AcpMessage): string {
    return `expand-${message.toolCallId ?? message.id}`;
  }

  /** Expanded shell body key for a tool call. */
  private shellKey(message: AcpMessage): string {
    return `shell-${message.toolCallId ?? message.id}`;
  }

  isExpanded(message: AcpMessage): boolean {
    // Only panels the user opened are stored: everything defaults to collapsed.
    return this.expandedToolDetails().has(this.detailKey(message));
  }

  isExecuteMessage(message: AcpMessage): boolean {
    return isExecuteToolCall(message);
  }

  toggleExpand(message: AcpMessage): void {
    if (isExecuteToolCall(message)) {
      this.toggleExpandedEntry(this.expandedShells, this.shellKey(message));
      return;
    }
    if (message.toolKind !== 'edit' && message.toolKind !== 'read' && !extractRagResult(message)) return;
    this.toggleExpandedEntry(this.expandedToolDetails, this.detailKey(message));
  }

  isShellExpanded(message: AcpMessage): boolean {
    return this.expandedShells().has(this.shellKey(message));
  }

  private toggleExpandedEntry(target: WritableSignal<ReadonlySet<string>>, key: string): void {
    target.update(prev => {
      const next = new Set(prev);
      if (!next.delete(key)) {
        next.add(key);
      }
      return next;
    });
  }

  /** Trailing summary of a grep/glob tool call row, e.g. `(4 matches)`. */
  searchSummary(info: GrepInfo | GlobInfo): string {
    this.translationRevisionSignal();
    if (info.matchCount === undefined) {
      return this.translations.translate('acp.chat.searchCompleted');
    }
    return `(${this.translations.translate('acp.chat.searchMatches', {
      count: info.matchCount,
      suffix: info.truncated ? '+' : '',
    })})`;
  }

  /**
   * @param options.openTail 末尾那一轮仍在生成中：此时「没有以 assistant 收尾」
   *   是进行中的常态，不能当成中断。仅当轮次确实已经结束（完成 / 取消 / 断开 /
   *   出错）时，末尾缺少 assistant 才意味着中断。
   */
  private groupMessages(messages: AcpMessage[], options?: { openTail?: boolean }): MessageGroup[] {
    const groups: MessageGroup[] = [];
    let currentRound: AcpMessage[] = [];

    for (const msg of messages) {
      if (msg.role === 'user') {
        if (currentRound.length > 0) {
          this.flushRound(groups, currentRound);
          currentRound = [];
        }
        groups.push({ type: 'user', messages: [msg] });
      } else if (msg.role === 'error') {
        // 错误消息独立成组：intermediate 组的模板没有 error 分支，
        // 混入 round 会不可见。
        if (currentRound.length > 0) {
          this.flushRound(groups, currentRound);
          currentRound = [];
        }
        groups.push({ type: 'error', messages: [msg] });
      } else {
        currentRound.push(msg);
      }
    }

    if (currentRound.length > 0) {
      this.flushRound(groups, currentRound);
    }

    // 生成中的轮次不产生中断分隔线：load/resume 到一个仍在后台跑的会话时，
    // 回放出来的末尾同样缺 assistant 消息，但后续增量还会继续追加分组，
    // 提前插一条分隔线就会把它永久留在对话中间。
    if (options?.openTail && groups.length > 0 && groups[groups.length - 1].type === 'interrupted') {
      groups.pop();
    }

    return groups;
  }

  /**
   * 一轮会话（两条 user 消息之间）内可能存在 1 : N 的 assistant 消息：
   * ACP 回放与实时推送都按 part 顺序给出 assistant → thought/tool_call → assistant …，
   * 只要中间插入了非 assistant 消息，就会新起一条 assistant 消息。
   *
   * 因此这里按出现顺序切分：每遇到一条 assistant 就单独成组（保留全部 N 条），
   * 它与下一条 assistant 之间的 thought/tool_call 归入一个可折叠的 intermediate 组；
   * 轮次末尾的步骤同样单独成组，不会被丢弃。
   */
  private flushRound(groups: MessageGroup[], round: AcpMessage[]): void {
    let steps: AcpMessage[] = [];

    for (const msg of round) {
      if (msg.role === 'assistant') {
        if (steps.length > 0) {
          groups.push({ type: 'intermediate', messages: steps });
          steps = [];
        }
        groups.push({ type: 'assistant', messages: [msg] });
      } else {
        steps.push(msg);
      }
    }

    if (steps.length > 0) {
      groups.push({ type: 'intermediate', messages: steps });
    }

    // 一轮对话没有以 assistant 回复收尾（缺少 assistant 消息，或最后只有
    // 思考/工具步骤），说明生成被中断（取消 / 断开 / 只执行了工具）；在轮次
    // 末尾补一条分隔线，避免步骤区看起来像正常结束。
    if (round.length > 0 && round[round.length - 1].role !== 'assistant') {
      groups.push({ type: 'interrupted', messages: [] });
    }
  }

  get hasPlans(): boolean {
    return this.acpService.plans().size > 0;
  }

  onScroll(): void {
    const element = this.messagesContainer?.nativeElement;
    if (!element) return;

    // During a programmatic jump the active prompt is the clicked one; ignore
    // the animation's intermediate (and clamped) positions.
    if (!this.jumping) {
      this.currentGroupIndex.set(this.scrollStrategy.getIndexAtOffset(element.scrollTop));
    }
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    this.isNearBottom.set(distance < NEAR_BOTTOM_PX);

    if (distance <= PIN_ENGAGE_PX) {
      // Back on the bottom (by any means): follow it again.
      this.scrollStrategy.setPinned(true);
      return;
    }

    // Only an explicit user gesture releases the pin. Programmatic corrections
    // (measurement passes, structural changes) must never stop the follow —
    // they used to flip `isNearBottom`, after which streaming silently stopped
    // scrolling for the rest of the turn.
    if (this.userScrolledRecently() && Date.now() >= this.ignoreUserScrollUntil) {
      this.scrollStrategy.setPinned(false);
    }
  }

  @HostListener('wheel')
  @HostListener('touchmove')
  onUserScrollGesture(): void {
    this.lastUserScrollAt = Date.now();
    // A real gesture always wins over the "jump to bottom" animation.
    this.ignoreUserScrollUntil = 0;
    // A real gesture also releases the prompt-jump lock so the active
    // highlight follows the user's scroll from now on.
    this.endJump();
  }

  @HostListener('pointerdown')
  onPointerGesture(): void {
    this.lastUserScrollAt = Date.now();
    this.endJump();
  }

  @HostListener('keydown', ['$event'])
  onUserKeyScroll(event: KeyboardEvent): void {
    if (['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End', ' '].includes(event.key)) {
      this.lastUserScrollAt = Date.now();
      this.endJump();
    }
  }

  private userScrolledRecently(): boolean {
    return Date.now() - this.lastUserScrollAt < USER_SCROLL_WINDOW_MS;
  }

  /** 防抖持久化当前会话的底部切片（单槽覆盖）。 */
  private scheduleViewportCacheWrite(): void {
    if (this.cacheWriteTimer !== null) {
      clearTimeout(this.cacheWriteTimer);
    }
    this.cacheWriteTimer = setTimeout(() => {
      this.cacheWriteTimer = null;
      this.writeViewportCacheNow();
    }, VIEWPORT_CACHE_DEBOUNCE_MS);
  }

  private writeViewportCacheNow(): void {
    const groups = untracked(() => this.groupedMessages());
    if (groups.length === 0) return;
    const sessionId = untracked(() => this.acpService.sessionState().sessionId);
    if (!sessionId || untracked(() => this.acpService.isReplayingHistory())) return;
    const range = this.scrollStrategy.getBottomCacheRange(VIEWPORT_CACHE_EXTRA_GROUPS);
    // 策略的高度表和分组数量还没同步时先跳过；下一次 renderVersion 变化会再排一次。
    if (range.dataLength !== groups.length || range.end !== groups.length) return;
    const start = Math.max(0, Math.min(range.start, groups.length - 1));
    const slice = groups.slice(start);
    if (slice.length === 0) return;
    this.acpService.saveChatViewportCache({
      sessionId,
      startIndex: start,
      totalGroups: groups.length,
      groups: slice,
      viewportHeight: this.messagesContainer?.nativeElement.clientHeight ?? 0,
    });
  }

  /**
   * Cold-start alignment after a history replay: park on the real bottom and
   * keep the transcript behind the loading layer until measurement converged.
   * When the cached tail was already on screen, swap in the live rows silently
   * (no loading overlay) so the background fetch never flashes.
   */
  private settleAfterLoad(fromCached = false): void {
    if (fromCached) {
      // 行索引从缓存切片的相对索引变成完整列表索引，旧测量不能复用。
      this.scrollStrategy.reset();
      this.scrollStrategy.setPinned(true);
      this.scrollStrategy.beginSettle(() => {
        this.isNearBottom.set(true);
        this.updateCurrentGroupIndex();
        this.schedulePostRevealRealign();
      });
      return;
    }
    this.settling.set(true);
    if (this.settleTimer !== null) {
      clearTimeout(this.settleTimer);
    }
    // Safety net: never leave the transcript covered if the strategy stalls.
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      this.settling.set(false);
      this.schedulePostRevealRealign();
    }, SETTLE_FALLBACK_MS);

    this.scrollStrategy.setPinned(true);
    this.scrollStrategy.beginSettle(() => {
      if (this.settleTimer !== null) {
        clearTimeout(this.settleTimer);
        this.settleTimer = null;
      }
      this.settling.set(false);
      this.isNearBottom.set(true);
      this.updateCurrentGroupIndex();
      this.schedulePostRevealRealign();
    });
  }

  /**
   * After the reveal paints, re-check the viewport size and rendered range one
   * frame later. Fixes first-load blank transcripts in embedded panels where
   * the initial settle ran before the overlay had a measurable height.
   */
  private schedulePostRevealRealign(): void {
    if (this.realignFrame !== null) {
      cancelAnimationFrame(this.realignFrame);
    }
    if (typeof requestAnimationFrame === 'undefined') {
      this.scrollStrategy.realign();
      this.updateCurrentGroupIndex();
      return;
    }
    this.realignFrame = requestAnimationFrame(() => {
      this.realignFrame = null;
      this.scrollStrategy.realign();
      this.updateCurrentGroupIndex();
    });
  }

  jumpToPrompt(groupIndex: number): void {
    this.scrollStrategy.setPinned(false);
    this.currentGroupIndex.set(groupIndex);
    this.jumping = true;
    if (this.jumpTimer !== null) {
      clearTimeout(this.jumpTimer);
    }
    // Fallback release in case `scrollend` never fires (e.g. already in place).
    this.jumpTimer = setTimeout(() => this.endJump(), 900);
    this.scrollStrategy.scrollToIndex(groupIndex, 'smooth');
  }

  /** Called by the viewport's `scrollend`: the jump animation has settled. */
  onScrollEnd(): void {
    this.endJump();
  }

  private endJump(): void {
    if (this.jumpTimer !== null) {
      clearTimeout(this.jumpTimer);
      this.jumpTimer = null;
    }
    if (!this.jumping) return;
    this.jumping = false;
    // Refresh the near-bottom state to the resting position without moving the
    // active prompt off the one the user selected.
    const element = this.messagesContainer?.nativeElement;
    if (element) {
      const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
      this.isNearBottom.set(distance < NEAR_BOTTOM_PX);
    }
  }

  private updateCurrentGroupIndex(): void {
    const element = this.messagesContainer?.nativeElement;
    if (!element) return;
    this.currentGroupIndex.set(this.scrollStrategy.getIndexAtOffset(element.scrollTop));
  }

  /** Explicit "jump to the newest message" (button and parent panels). */
  scrollToBottom(smooth = true): void {
    this.ignoreUserScrollUntil = Date.now() + (smooth ? 700 : 100);
    this.scrollStrategy.scrollToBottomNow(smooth ? 'smooth' : 'auto');
    this.isNearBottom.set(true);
  }

  /**
   * Scroll the message list by delta Y (pixels).
   * Called by parent panel to enable area-wide scroll.
   */
  scrollByDelta(deltaY: number): void {
    const element = this.messagesContainer?.nativeElement;
    if (!element) return;
    // Wheel events handled by the parent panel never reach this component's
    // host listeners, so record the intent here.
    this.lastUserScrollAt = Date.now();
    if (deltaY < 0) {
      this.scrollStrategy.setPinned(false);
    }
    element.scrollTop += deltaY;
  }

  trackByMessageId(index: number, message: AcpMessage): string {
    return message.id;
  }

  trackByGroupIndex(index: number, group: MessageGroup): string {
    return group.id ?? group.messages[0]?.id ?? `group-${index}`;
  }

  formatTime(date: Date): string {
    return date.toLocaleTimeString(this.translations.locale(), { hour: '2-digit', minute: '2-digit' });
  }

  blockDataUrl(block: ImageContent | AudioContent): string {
    return `data:${block.mimeType};base64,${block.data}`;
  }

  resourcePreview(block: EmbeddedResource): string {
    const text = block.resource.text ?? '';
    return text.length > 200 ? text.slice(0, 200) + '…' : text;
  }

  resourceDownloadUrl(block: EmbeddedResource): string {
    const mime = block.resource.mimeType ?? 'application/octet-stream';
    return `data:${mime};base64,${block.resource.blob ?? ''}`;
  }

  /** Display title of a tool call: `execute` calls are labelled by their input kind. */
  getToolTitle(message: AcpMessage): string {
    this.translationRevisionSignal();
    if (isExecuteToolCall(message)) {
      const rawInput = message.toolRawInput as any;
      const isCode = typeof rawInput?.code === 'string' && rawInput.code.trim().length > 0;
      return this.translations.translate(isCode ? 'acp.chat.execute' : 'acp.chat.shell');
    }
    return message.toolTitle || '';
  }

  /** Type badge for a tool call; hides the meaningless `other` kind. */
  getToolKindBadge(message: AcpMessage): string | null {
    this.translationRevisionSignal();
    if (isExecuteToolCall(message)) {
      const rawInput = message.toolRawInput as any;
      const isCode = typeof rawInput?.code === 'string' && rawInput.code.trim().length > 0;
      return isCode ? this.translations.translate('acp.chat.toolKindCode') : null;
    }
    if (!message.toolKind || message.toolKind === 'other') return null;
    return message.toolKind;
  }

  getToolStatusLabel(status?: string): string {
    this.translationRevisionSignal();
    switch (status) {
      case 'pending': return this.translations.translate('acp.chat.status.waiting');
      case 'in_progress': return this.translations.translate('acp.chat.status.inProgress');
      case 'completed': return this.translations.translate('acp.chat.status.completed');
      case 'failed': return this.translations.translate('acp.chat.status.failed');
      default: return this.translations.translate('acp.chat.status.unknown');
    }
  }

  formatJson(obj: unknown): string {
    if (!obj) return '';
    try {
      return JSON.stringify(obj, null, 2);
    } catch {
      return String(obj);
    }
  }

  hasTodos(message: AcpMessage): boolean {
    return this.getTodos(message) !== null;
  }

  getTodos(message: AcpMessage): Array<{ content: string; status: string; priority: string }> | null {
    const rawOutput = message.toolRawOutput as any;
    const fromOutput = rawOutput?.metadata?.todos;
    if (Array.isArray(fromOutput) && fromOutput.length > 0) return fromOutput;
    const rawInput = message.toolRawInput as any;
    const fromInput = rawInput?.todos;
    if (Array.isArray(fromInput) && fromInput.length > 0) return fromInput;
    return null;
  }

  totalCount(message: AcpMessage): number {
    return this.getTodos(message)?.length ?? 0;
  }

  getQuestions(message: AcpMessage): QuestionItem[] {
    const rawInput = message.toolRawInput as any;
    if (rawInput && Array.isArray(rawInput.questions)) {
      return rawInput.questions;
    }
    return [];
  }

  onQuestionSubmit(toolCallId: string, answers: string[]): void {
    this.acpService.submitQuestionAnswers(toolCallId, answers);
  }

  onQuestionIgnore(toolCallId: string): void {
    this.acpService.ignoreQuestions(toolCallId);
  }
}
