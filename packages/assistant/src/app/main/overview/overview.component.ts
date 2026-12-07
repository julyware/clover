import { Component, computed, inject, output } from '@angular/core';
import { AcpService } from '../../shared/acp/acp.service';
import { TranslatePipe } from '../../shared/i18n/translate.pipe';
import { TranslationService } from '../../shared/i18n/translation.service';

/**
 * Overview 面板：只展示当前激活 session/task 的派生信息，完全依赖 AcpService，
 * 与 content 组件的文件树 / tab 状态无关，因此从 ContentComponent 中独立出来，
 * 由 AppComponent 挂载到中间面板（与 workspace 互斥）。
 */
@Component({
  selector: 'ast-overview',
  templateUrl: './overview.component.html',
  styleUrls: ['./overview.component.css'],
  standalone: true,
  imports: [TranslatePipe],
})
export class OverviewComponent {
  private acpService = inject(AcpService);
  private readonly translations = inject(TranslationService);
  protected readonly translationRevisionSignal = this.translations.revision;

  /** 点击任意卡片即关闭 overview，回到 workspace */
  readonly closed = output<void>();

  close(): void {
    this.closed.emit();
  }

  /** 激活会话标题；无会话时回退到选中项目/任务名 */
  readonly overviewSessionTitle = computed(() => {
    this.translationRevisionSignal();
    const state = this.acpService.sessionState();
    const title = state.title?.trim();
    if (title) return title;
    const info = this.acpService.getSelectedProjectInfo(this.acpService.selectedProjectPath());
    if (info) return info.name;
    if (state.cwd) return state.cwd.split(/[/\\]/).pop() || state.cwd;
    return this.acpService.hasActiveSession()
      ? this.translations.translate('workspace.agent.untitledSession')
      : this.translations.translate('workspace.agent.newTask');
  });

  /** 连接状态徽标 */
  readonly overviewStatus = computed<{ label: string; cls: string }>(() => {
    const state = this.acpService.sessionState();
    if (state.error) return { label: 'workspace.overview.status.error', cls: 'status-error' };
    if (state.isConnecting) return { label: 'workspace.overview.status.connecting', cls: 'status-connecting' };
    if (state.isConnected && state.agentConnected) return { label: 'workspace.overview.status.connected', cls: 'status-connected' };
    if (state.isConnected) return { label: 'workspace.overview.status.agentOffline', cls: 'status-error' };
    if (this.acpService.hasActiveSession()) return { label: 'workspace.overview.status.disconnected', cls: 'status-idle' };
    return { label: 'workspace.overview.status.idle', cls: 'status-idle' };
  });

  /** 当前激活会话所属 agent（优先会话记录中的 agentId，其次选中的 agent） */
  readonly overviewAgent = computed<{ name: string; badge: string } | null>(() => {
    let agentId = this.acpService.selectedAgent()?.id;
    const sessionId = this.acpService.sessionState().sessionId;
    if (sessionId) {
      const sessionInfo = this.acpService.findSessionInfo(
        sessionId,
        this.acpService.getSelectedProjectInfo(this.acpService.selectedProjectPath())
      );
      if (sessionInfo.agentId) agentId = sessionInfo.agentId;
    }
    const agent = this.acpService.findInstalledAgent(agentId);
    if (!agent) return null;
    const badges: Record<string, string> = {
      opencode: 'OC', claude: 'CL', codex: 'CX', gemini: 'GM', qwen: 'QW', augment: 'AU'
    };
    return { name: agent.name, badge: badges[agent.id] ?? '??' };
  });

  readonly overviewModelLabel = computed(() => this.readConfigOptionLabel('model'));
  readonly overviewModeLabel = computed(() => this.readConfigOptionLabel('mode'));

  private readConfigOptionLabel(category: 'model' | 'mode'): string {
    const config = this.acpService.sessionState().configOptions
      ?.find(o => o.category === category && o.type === 'select');
    if (!config) return '';
    const option = config.options?.find(o => o.value === config.currentValue);
    return option?.name ?? String(config.currentValue ?? '');
  }

  /** 当前选中的项目/任务（回退到会话 cwd） */
  readonly overviewProject = computed<{ name: string; type: 'project' | 'task'; path: string } | null>(() => {
    const path = this.acpService.selectedProjectPath();
    const info = this.acpService.getSelectedProjectInfo(path);
    if (info) return { name: info.name, type: info.type, path: info.path };
    const fallback = this.acpService.sessionState().cwd ?? path;
    if (!fallback) return null;
    return { name: fallback.split(/[/\\]/).pop() || fallback, type: 'project', path: fallback };
  });

  readonly overviewMessageCount = computed(() => this.acpService.messageCount());
  readonly overviewProcessing = computed(() => this.acpService.isCurrentSessionProcessing());

  readonly overviewActivityText = computed(() => {
    this.translationRevisionSignal();
    const messages = this.acpService.messages();
    const last = messages[messages.length - 1];
    if (!last?.timestamp) return this.translations.translate('workspace.overview.noMessagesYet');
    const rel = this.getRelativeTime(last.timestamp);
    return rel === this.translations.translate('workspace.overview.relativeTime.justNow')
      ? this.translations.translate('workspace.overview.activeJustNow')
      : this.translations.translate('workspace.overview.activeAgo', { relative: rel });
  });

  readonly overviewTokensValue = computed(() => {
    this.translationRevisionSignal();
    const usage = this.acpService.usage();
    if (!usage) return '—';
    return usage.used !== undefined
      ? this.translations.translate('workspace.overview.tokensValue', { count: this.formatCount(usage.used) })
      : '—';
  });

  readonly overviewTokensSub = computed(() => {
    this.translationRevisionSignal();
    const plan = this.overviewPlanProgress();
    if (plan) {
      return this.translations.translate('workspace.overview.planProgress', {
        done: plan.done,
        total: plan.total,
      });
    }
    const usage = this.acpService.usage();
    if (!usage) return this.translations.translate('workspace.overview.noUsageYet');
    const details: string[] = [];
    if (usage.size !== undefined) {
      details.push(this.translations.translate('workspace.overview.tokensValue', { count: this.formatCount(usage.size) }));
    }
    if (usage.cost) {
      details.push(`${this.formatCost(usage.cost.amount)} ${usage.cost.currency}`);
    }
    return details.length > 0 ? details.join(' · ') : this.translations.translate('workspace.overview.noUsageYet');
  });

  readonly overviewPlanProgress = computed(() => {
    let total = 0;
    let done = 0;
    this.acpService.plans().forEach(plan => plan.entries.forEach(entry => {
      total++;
      if (entry.status === 'completed') done++;
    }));
    return total ? { done, total } : null;
  });

  private getRelativeTime(date: Date | string): string {
    const diffMs = Date.now() - new Date(date).getTime();
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 1) return this.translations.translate('workspace.overview.relativeTime.justNow');
    if (diffMin < 60) return this.translations.translate('workspace.overview.relativeTime.minutes', { count: diffMin });
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return this.translations.translate('workspace.overview.relativeTime.hours', { count: diffHr });
    return this.translations.translate('workspace.overview.relativeTime.days', { count: Math.floor(diffHr / 24) });
  }

  private formatCount(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
    return String(n);
  }

  private formatCost(amount: number): string {
    return new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 6 }).format(amount);
  }
}
