import { Component, inject, OnDestroy, OnInit, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { SkillService, type SkillInfo } from '../skills/skill.service';
import { BUILT_IN_SKILL_NAMES } from './built-in-skills';
import { SkeletonGate, createSkeletonRows } from '../skeleton/skeleton';
import { LocalServerService } from '../local-server/local-server.service';
import {
  SkillCatalogService,
  sanitizeSkillName,
  type CatalogSkillItem,
  type CatalogSourceState,
} from './skill-catalog.service';
import { TranslatePipe } from '../i18n/translate.pipe';
import { TranslationService } from '../i18n/translation.service';

type ManagerTab = 'configured' | 'catalog';

@Component({
  selector: 'app-skill-manager',
  standalone: true,
  imports: [CommonModule, FormsModule, TranslatePipe],
  templateUrl: './skill-manager.component.html',
  styleUrls: ['./skill-manager.component.css'],
})
export class SkillManagerComponent implements OnInit, OnDestroy {
  private readonly translations = inject(TranslationService);
  protected readonly translationRevisionSignal = this.translations.revision;
  private readonly skillService = inject(SkillService);
  private readonly catalogService = inject(SkillCatalogService);
  private readonly localServer = inject(LocalServerService);

  skills: SkillInfo[] = [];
  loading = false;
  error: string | null = null;

  showForm = false;
  viewMode = false;
  editingSkill: SkillInfo | null = null;
  formData = this.getEmptyForm();
  nameError: string | null = null;

  // HTTP Catalog 浏览（浏览器直连各 catalog 的 index.json）
  tab: ManagerTab = 'configured';
  catalogSources: CatalogSourceState[] = [];
  /** catalog 加载态。用 signal —— zoneless 变更检测下，普通字段在 Promise
   *  回调里赋值不保证触发刷新，signal 写入则一定触发。 */
  catalogLoading = signal(false);
  /** 首屏骨架屏可见态。独立于 catalogLoading —— 后者会在收到数据时立即
   *  置 false，而骨架需要按最短展示时长延后消失。 */
  catalogSkeleton = signal(false);
  catalogSearch = '';
  /** 正在安装的条目 key（防连点）。 */
  installingKey: string | null = null;
  private catalogLoaded = false;

  /** 骨架屏占位行。 */
  readonly skeletonRows = createSkeletonRows();
  /** 骨架屏最短展示时长闸门。 */
  private readonly skeletonGate = new SkeletonGate();

  ngOnInit(): void {
    this.loadSkills();
  }

  ngOnDestroy(): void {
    this.skeletonGate.clear();
  }

  loadSkills(): void {
    this.loading = true;
    this.error = null;

    this.skillService.refresh()
      .then(() => {
        this.skills = this.skillService.skills();
        this.loading = false;
      })
      .catch(err => {
        this.error = this.translations.translate('managers.skill.errors.loadFailed');
        this.loading = false;
        console.error('Failed to load skills:', err);
      });
  }

  /* ---------------------------------------------------------------------- */
  /* HTTP Catalog（浏览器直连查询，后端不缓存）                               */
  /* ---------------------------------------------------------------------- */

  switchTab(tab: ManagerTab): void {
    this.tab = tab;
    if (tab === 'catalog' && !this.catalogLoaded) {
      this.loadCatalogs();
    }
  }

  /** 加载全部 catalog 源（配置 ∪ 内置默认；单源失败只标记该源）。 */
  loadCatalogs(): void {
    this.catalogLoaded = true;
    this.catalogLoading.set(true);
    this.catalogSkeleton.set(true);
    this.skeletonGate.begin();
    const configUrls = this.skillService.catalogs();
    this.catalogService
      .loadSources(configUrls, url => configUrls.includes(url))
      .then(sources => {
        this.catalogSources = sources;
        this.catalogLoading.set(false);
        this.finishCatalogSkeleton();
      })
      .catch(err => {
        // error 是普通字段，必须在 signal 写入（触发变更检测）之前赋值，
        // 否则模板可能读到上一轮的旧值。
        this.error = this.translations.translate('managers.skill.errors.catalogFailed');
        this.catalogLoading.set(false);
        this.finishCatalogSkeleton();
        console.error('Failed to load skill catalogs:', err);
      });
  }

  /**
   * 结束骨架屏。
   *
   * 骨架至少展示 MIN_SKELETON_DURATION，避免请求秒回时骨架一闪而过。
   */
  private finishCatalogSkeleton(): void {
    this.skeletonGate.end(() => this.catalogSkeleton.set(false));
  }

  /** 过滤后的全部条目（跨源扁平化，按名称排序）。 */
  get filteredCatalogItems(): Array<{ item: CatalogSkillItem; source: CatalogSourceState }> {
    const query = this.catalogSearch.trim().toLowerCase();
    const rows: Array<{ item: CatalogSkillItem; source: CatalogSourceState }> = [];
    for (const source of this.catalogSources) {
      for (const item of source.items) {
        if (
          query &&
          !item.name.toLowerCase().includes(query) &&
          !item.description.toLowerCase().includes(query)
        ) {
          continue;
        }
        rows.push({ item, source });
      }
    }
    return rows.sort((a, b) => a.item.name.localeCompare(b.item.name));
  }

  /** 本地已安装（同名 skill 存在）。 */
  isInstalled(item: CatalogSkillItem): boolean {
    const local = sanitizeSkillName(item.name);
    return !!local && this.skills.some(s => s.name === local);
  }

  /** 条目来源标签（host/…）。 */
  sourceLabel(source: CatalogSourceState): string {
    return source.label;
  }

  /** 安装 catalog 条目：取回内容（+附属文件）→ POST /api/skills → 刷新列表。 */
  installSkill(item: CatalogSkillItem): void {
    if (this.installingKey) return;
    this.error = null;

    const localName = sanitizeSkillName(item.name);
    if (localName && this.skills.some(s => s.name === localName)) {
      if (!confirm(this.translations.translate('managers.skill.confirmOverwrite', { name: localName }))) return;
    }

    this.installingKey = item.key;
    this.catalogService
      .prepareInstall(item)
      .then(prepared =>
        fetch(`${this.localServer.getBaseUrl()}/api/skills`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(prepared),
        }).then(res => res.json()),
      )
      .then(data => {
        if (data.error) {
          this.error = data.error;
        } else {
          this.loadSkills();
        }
      })
      .catch(err => {
        this.error = err instanceof Error && err.message ? err.message : this.translations.translate('managers.skill.errors.installFailed');
        console.error('Failed to install skill from catalog:', err);
      })
      .finally(() => {
        this.installingKey = null;
      });
  }

  /* ---------------------------------------------------------------------- */
  /* Configured 列表 / 表单（原有逻辑）                                       */
  /* ---------------------------------------------------------------------- */

  openAddForm(): void {
    this.editingSkill = null;
    this.viewMode = false;
    this.formData = this.getEmptyForm();
    this.nameError = null;
    this.showForm = true;
  }

  openEditForm(skill: SkillInfo): void {
    if (this.isBuiltIn(skill.name)) {
      this.openViewForm(skill);
      return;
    }
    this.editingSkill = skill;
    this.viewMode = false;
    this.formData = { ...skill };
    this.nameError = null;
    this.showForm = true;
  }

  openViewForm(skill: SkillInfo): void {
    this.editingSkill = skill;
    this.viewMode = true;
    this.formData = { ...skill };
    this.nameError = null;
    this.showForm = true;
  }

  isBuiltIn(name: string): boolean {
    return BUILT_IN_SKILL_NAMES.has(name);
  }

  closeForm(): void {
    this.showForm = false;
    this.viewMode = false;
    this.editingSkill = null;
    this.formData = this.getEmptyForm();
    this.nameError = null;
  }

  onNameChange(): void {
    this.nameError = null;
  }

  saveSkill(): void {
    const name = this.formData.name?.trim();
    const content = this.formData.content || '';

    if (!name) {
      this.nameError = this.translations.translate('managers.skill.errors.nameRequired');
      return;
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
      this.nameError = this.translations.translate('managers.skill.errors.nameInvalid');
      return;
    }
    if (!content.trim()) {
      this.error = this.translations.translate('managers.skill.errors.contentRequired');
      return;
    }

    this.formData.name = name;
    this.formData.description = this.formData.description?.trim() || '';
    this.formData.content = content;

    const base = this.localServer.getBaseUrl();
    const url = this.editingSkill
      ? `${base}/api/skills/${encodeURIComponent(this.editingSkill.name)}`
      : `${base}/api/skills`;
    const method = this.editingSkill ? 'PUT' : 'POST';

    fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(this.formData),
    })
      .then(res => res.json())
      .then(data => {
        if (data.error) {
          this.error = data.error;
        } else {
          this.closeForm();
          this.loadSkills();
        }
      })
      .catch(err => {
        this.error = this.translations.translate('managers.skill.errors.saveFailed');
        console.error('Failed to save skill:', err);
      });
  }

  copySkill(name: string): void {
    fetch(`${this.localServer.getBaseUrl()}/api/skills/${encodeURIComponent(name)}/duplicate`, { method: 'POST' })
      .then(res => res.json())
      .then(data => {
        if (data.error) {
          this.error = data.error;
        } else {
          this.loadSkills();
        }
      })
      .catch(err => {
        this.error = this.translations.translate('managers.skill.errors.copyFailed');
        console.error('Failed to copy skill:', err);
      });
  }

  deleteSkill(name: string): void {
    if (!confirm(this.translations.translate('managers.skill.confirmDelete', { name }))) {
      return;
    }

    fetch(`${this.localServer.getBaseUrl()}/api/skills/${encodeURIComponent(name)}`, { method: 'DELETE' })
      .then(res => res.json())
      .then(data => {
        if (data.error) {
          this.error = data.error;
        } else {
          this.loadSkills();
        }
      })
      .catch(err => {
        this.error = this.translations.translate('managers.skill.errors.deleteFailed');
        console.error('Failed to delete skill:', err);
      });
  }

  private getEmptyForm(): SkillInfo {
    return { name: '', description: '', content: '' };
  }
}
