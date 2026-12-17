import { Component, inject, input, output, signal } from "@angular/core";

import { CoreService } from '../../core.service';
import { NotificationService } from '../../shared/notification/notification.service';
import { TranslatePipe } from '../../shared/i18n/translate.pipe';
import { TranslationService } from '../../shared/i18n/translation.service';
import { CLOVER_EXTERNAL_BASE_URL } from '../../shared/clover-urls';
import { TitlebarComponent } from '../../shared/titlebar/titlebar.component';
import { clearCachedChatViewport } from '../../shared/acp/chat-viewport-cache.util';

interface DashboardCategory {
  id: string;
  label: string;
}

@Component({
  selector: 'div[user-center]',
  standalone: true,
  imports: [TranslatePipe, TitlebarComponent],
  templateUrl: './user-center.component.html',
  styleUrls: ['./user-center.component.css']
})
export class UserCenterComponent {
  protected coreService = inject(CoreService)
  protected notificationService = inject(NotificationService)
  private readonly translations = inject(TranslationService);
  protected readonly translationRevisionSignal = this.translations.revision;

  /** Whether the window has a native title bar; false renders the in-app titlebar. */
  readonly hasNativeTitleBar = input(true);
  readonly previousViewId = input<number>(1);
  readonly goBack = output<number>();

  categories: DashboardCategory[] = [
    { id: 'profile', label: 'profile.categories.profile' },
    { id: 'overview', label: 'profile.categories.overview' },
    { id: 'activity', label: 'profile.categories.activity' },
    { id: 'account', label: 'profile.categories.account' },
  ];

  selectedCategory = signal<string>('profile');

  get userAvatarUrl(): string {
    const avatar = this.coreService.userData?.avatar;
    if (!avatar) {
      return '/assets/default-avatar.png';
    }
    // Keep absolute or inline avatars untouched, prefix relative paths only.
    if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(avatar) || avatar.startsWith('data:')) {
      return avatar;
    }
    return `${CLOVER_EXTERNAL_BASE_URL}${avatar.startsWith('/') ? '' : '/'}${avatar}`;
  }

  get serverCount(): number {
    return this.coreService.serverList?.length || 0;
  }

  setActiveCategory(id: string) {
    this.selectedCategory.set(id);
  }

  signOut() {
    localStorage.clear();
    sessionStorage.clear();
    void clearCachedChatViewport();
    this.coreService.isAuthenticated.set(false);
    this.notificationService.showNotification(
      this.translations.translate('profile.notifications.signedOut'),
      'info',
    );
  }

  onGoBack() {
    this.goBack.emit(this.previousViewId());
  }
}
