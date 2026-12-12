import { Component, inject, signal, computed, ViewChild, ElementRef, HostListener, viewChild, effect, PLATFORM_ID } from '@angular/core';
import { CommonModule, isPlatformBrowser } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { AcpService, stripShimExtension } from './acp.service';
import { uuid } from '../uuid.util';
import { AcpSseService } from './acp-sse.service';
import { AcpRegistryDialogComponent, type AcpRegistryAgent } from './acp-registry-dialog.component';
import { AddAgentFromDiskDialogComponent, type AddDiskAgentRequest } from './add-agent-from-disk-dialog.component';
import { NotificationService } from '../notification/notification.service';
import type { AgentConfig } from './acp-agent.types';
import type { ContentBlock, SessionInfo } from './acp.model';
import type { ProjectInfo } from './acp.service';
import { LocalServerService } from '../local-server/local-server.service';
import { FilePickerDialogComponent } from '../../shared/file-picker-dialog/file-picker-dialog.component';
import { AstModalComponent } from '../../shared/ast-modal/ast-modal.component';
import { DropdownPlacementDirective } from './dropdown-placement.directive';
import { SkillService } from '../skills/skill.service';
import { LayoutService } from '../../main/layout.service';
import { TranslatePipe } from '../i18n/translate.pipe';
import { TranslationService, type TranslationParams } from '../i18n/translation.service';
import {
  buildThemePrompt,
  THEME_PROMPT_SEEDS,
  THEME_SKILL_NAME,
  type ThemePromptSeed,
} from '../skill-manager/built-in/theme-prompt-seeds';
import {
  findChipCategoryIdByLabel,
  FLAT_THEME_CHIPS,
  THEME_CHIP_CATEGORIES,
  type ThemeChip,
  type ThemeChipCategory,
} from '../skill-manager/built-in/theme-chips-library';

const MAX_FILE_SIZE = 10 * 1024 * 1024;
const TEXT_MIME_TYPES = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-javascript',
  'application/typescript',
  'application/x-typescript',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/x-sh',
  'application/sql',
]);

export interface AttachmentEntry {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  kind: 'image' | 'audio' | 'text' | 'blob' | 'link';
  preview?: string;
  block: ContentBlock;
}

interface McpServerOption {
  name: string;
  type: string;
  description: string;
}

type ChatInputError =
  | { kind: 'translation'; key: string; params?: TranslationParams }
  | { kind: 'message'; message: string };

@Component({
  selector: 'app-acp-chat-input',
  standalone: true,
  imports: [CommonModule, FormsModule, FilePickerDialogComponent, AstModalComponent, DropdownPlacementDirective, AcpRegistryDialogComponent, AddAgentFromDiskDialogComponent, TranslatePipe],
  templateUrl: './acp-chat-input.component.html',
  styles: [`
    :host {
      display: block;
      flex-shrink: 0;
      align-self: center;
      width: 100%;
      min-width: 0;
      padding-left: 0;
      padding-right: 0;
    }
    :host(.welcome-chat-input) {
      padding-left: 16px;
      padding-right: 16px;
    }
    @container (min-width: 800px) {
      :host(:not(.welcome-chat-input)) {
        padding-left: 15%;
        padding-right: 15%;
      }
      :host(.welcome-chat-input) {
        padding-left: calc(15% + 16px);
        padding-right: calc(15% + 16px);
      }
    }
    .acp-chat-input-container {
      padding: 8px 12px 12px;
    }
    :host(.welcome-chat-input) .acp-chat-input-container {
      width: 100%;
      max-width: 840px;
      margin-left: auto;
      margin-right: auto;
    }
    .acp-chat-input-box {
      position: relative;
      border: 1px solid var(--vscode-border-color);
      border-radius: 12px;
      background-color: var(--vscode-background);
      overflow: visible;
      transition: border-color var(--vscode-motion-duration) var(--vscode-motion-easing);
    }
    .acp-chat-input-box:focus-within {
      border-color: var(--vscode-border-color);
    }
    .acp-chat-input-box.drag-over {
      border-color: var(--vscode-border-color);
      box-shadow: 0 0 0 1px var(--vscode-accent-color) inset;
    }
    .acp-chat-input-box.theme-scenario {
      border-color: var(--vscode-primary-background);
      background-image: var(--vscode-bg-gradient);
    }
    .theme-scenario-bar {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 8px 14px 0;
    }
    .theme-scenario-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      align-self: flex-start;
      padding: 3px 6px 3px 8px;
      border: 1px solid var(--vscode-primary-background);
      border-radius: 999px;
      background-color: var(--vscode-hover-background);
      color: var(--vscode-foreground);
      font-size: 11px;
      font-weight: 600;
      line-height: 1.3;
    }
    .theme-scenario-chip svg {
      flex-shrink: 0;
      color: var(--vscode-primary-background);
    }
    .theme-scenario-clear {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 16px;
      height: 16px;
      padding: 0;
      border: none;
      border-radius: 50%;
      background: transparent;
      color: inherit;
      cursor: pointer;
      opacity: 0.7;
      transition: opacity 0.15s, background-color 0.15s;
    }
    .theme-scenario-clear:hover {
      opacity: 1;
      background-color: var(--vscode-hover-background);
    }
    .theme-seed-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .theme-seed-chip {
      padding: 3px 10px;
      border: 1px solid var(--vscode-border-color);
      border-radius: 999px;
      background: transparent;
      color: var(--vscode-foreground);
      font-size: 11px;
      cursor: pointer;
      transition: background-color 0.15s, border-color 0.15s;
    }
    .theme-seed-chip:hover {
      background-color: var(--vscode-hover-background);
      border-color: var(--vscode-primary-background);
    }
    .theme-scenario-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .theme-chips-entry {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      flex-shrink: 0;
      padding: 3px 10px;
      border: 1px solid var(--vscode-border-color);
      border-radius: 999px;
      background: transparent;
      color: var(--vscode-foreground);
      font-size: 11px;
      cursor: pointer;
      transition: background-color 0.15s, border-color 0.15s, color 0.15s;
    }
    .theme-chips-entry svg {
      flex-shrink: 0;
    }
    .theme-chips-entry:hover,
    .theme-chips-entry.active {
      background-color: var(--vscode-hover-background);
      border-color: var(--vscode-primary-background);
    }
    .theme-chips-entry.active {
      color: var(--vscode-primary-background);
    }
    .theme-chips-dialog-body {
      display: flex;
      align-items: stretch;
      gap: 12px;
      padding: 6px 14px 14px;
      overflow: hidden;
      box-sizing: border-box;
    }
    .theme-chips-cats {
      display: flex;
      flex-direction: column;
      gap: 4px;
      width: 150px;
      flex-shrink: 0;
      overflow-y: auto;
    }
    .theme-chips-cat {
      flex-shrink: 0;
      text-align: left;
      padding: 8px 12px;
      border: none;
      border-radius: 8px;
      background: transparent;
      color: var(--vscode-foreground);
      font-size: 14px;
      line-height: 1.4;
      cursor: pointer;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      transition: background-color 0.15s, color 0.15s;
    }
    .theme-chips-cat:hover {
      background-color: var(--vscode-hover-background);
    }
    .theme-chips-cat.active {
      background-color: var(--vscode-hover-background);
      color: var(--vscode-primary-background);
      font-weight: 600;
    }
    .theme-chips-grid {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      flex: 1;
      min-width: 0;
      align-content: flex-start;
      overflow-y: auto;
      padding-right: 4px;
    }
    .theme-chips-item {
      flex-shrink: 0;
      padding: 6px 14px;
      border: 1px solid var(--vscode-border-color);
      border-radius: 999px;
      background: transparent;
      color: var(--vscode-foreground);
      font-size: 14px;
      line-height: 1.4;
      cursor: pointer;
      transition: background-color 0.15s, border-color 0.15s;
    }
    .theme-chips-item:hover {
      background-color: var(--vscode-hover-background);
      border-color: var(--vscode-primary-background);
    }
    .acp-chat-attachments {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      padding: 6px 14px 0;
    }
    .chat-agent-reconnect-banner {
      display: flex;
      align-items: center;
      gap: 6px;
      margin: 6px 14px 0;
      padding: 6px 8px;
      border: 1px solid var(--vscode-editorWarning-border, #cca700);
      border-radius: 8px;
      background-color: var(--vscode-inputValidation-warningBackground);
      color: var(--vscode-editorWarning-foreground);
      font-size: 12px;
      line-height: 1.4;
    }
    .chat-agent-reconnect-banner svg {
      flex-shrink: 0;
    }
    .attach-chip {
      display: flex;
      align-items: center;
      gap: 6px;
      max-width: 220px;
      padding: 3px 6px 3px 4px;
      border: 1px solid var(--vscode-border-color);
      border-radius: 8px;
      background-color: var(--vscode-background);
      font-size: 11px;
      line-height: 1.3;
    }
    .attach-thumb {
      width: 24px;
      height: 24px;
      border-radius: 4px;
      object-fit: cover;
      flex-shrink: 0;
    }
    .attach-icon {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 24px;
      flex-shrink: 0;
      color: var(--vscode-accent-color);
    }
    .attach-icon svg {
      width: 14px;
      height: 14px;
    }
    .attach-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
      min-width: 0;
      color: var(--vscode-foreground);
    }
    .attach-remove {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 16px;
      height: 16px;
      padding: 0;
      border: none;
      border-radius: 4px;
      background: transparent;
      color: var(--vscode-foreground);
      cursor: pointer;
      opacity: 0.6;
      flex-shrink: 0;
      transition: opacity 0.15s, background-color 0.15s;
    }
    .attach-remove:hover {
      opacity: 1;
      background-color: var(--vscode-hover-background);
    }
    .acp-chat-link-input {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 6px 14px 0;
    }
    .acp-chat-link-input input {
      flex: 1;
      min-width: 0;
      padding: 4px 8px;
      border: 1px solid var(--vscode-border-color);
      border-radius: 6px;
      background-color: var(--vscode-background);
      color: var(--vscode-foreground);
      font-size: 12px;
      outline: none;
    }
    .acp-chat-link-input input:focus {
      border-color: var(--vscode-accent-color);
    }
    .link-add-btn,
    .link-cancel-btn {
      padding: 4px 10px;
      border: 1px solid var(--vscode-border-color);
      border-radius: 6px;
      background: transparent;
      color: var(--vscode-foreground);
      font-size: 12px;
      cursor: pointer;
      flex-shrink: 0;
    }
    .link-add-btn {
      background-color: var(--vscode-primary-background);
      color: var(--vscode-foreground);
      border-color: transparent;
    }
    .link-add-btn:disabled {
      opacity: 0.4;
      cursor: not-allowed;
    }
    .chat-common-error-box {
      position: absolute;
      top: -42px;
      left: 0;
      right: 0;
      z-index: 1001;
      padding: 0 12px;
    }
    .chat-error-banner {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 6px 8px;
      border: 1px solid var(--vscode-inputValidation-errorBorder, #f14c4c);
      border-radius: 8px;
      background-color: var(--vscode-inputValidation-errorBackground);
      color: var(--vscode-errorForeground);
      font-size: 12px;
      line-height: 1.4;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.2);
    }
    .chat-error-text {
      flex: 1;
      word-break: break-word;
    }
    .chat-error-close {
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      width: 18px;
      height: 18px;
      padding: 0;
      border: none;
      border-radius: 4px;
      background: transparent;
      color: inherit;
      cursor: pointer;
      opacity: 0.7;
      transition: opacity 0.15s, background-color 0.15s;
    }
    .chat-error-close:hover {
      opacity: 1;
      background-color: var(--vscode-hover-background);
    }
    .message-textarea {
      display: block;
      width: 100%;
      resize: none;
      border: none;
      padding: 14px 14px 6px;
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      color: var(--vscode-foreground);
      background: transparent;
      outline: none;
      min-height: 72px;
      max-height: 240px;
      line-height: 1.6;
      overflow-y: hidden;
    }
    .message-textarea:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    .message-textarea::placeholder {
      color: var(--vscode-foreground);
      opacity: 0.4;
    }
    /*
     * The toolbar is a single row that must never be wider than the composer:
     * the left group (attach / link / agent / mode / model / mcp) is the only
     * shrinkable part, the right group (settings / send) always stays intact.
     * The left group deliberately keeps overflow visible so the popup menus
     * anchored inside it are not clipped; each tag button truncates its label
     * instead (see .toolbar-tag-btn).
     */
    .acp-chat-toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      min-width: 0;
      padding: 4px 6px 6px;
    }
    .acp-chat-toolbar-left,
    .acp-chat-toolbar-right {
      display: flex;
      align-items: center;
      gap: 2px;
      min-width: 0;
    }
    .acp-chat-toolbar-left {
      flex: 1 1 auto;
    }
    .acp-chat-toolbar-right {
      flex: 0 0 auto;
    }
    .toolbar-icon-btn {
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      width: 28px;
      height: 28px;
      border: none;
      border-radius: 6px;
      background: transparent;
      color: var(--vscode-foreground);
      cursor: pointer;
      opacity: 0.6;
      transition: opacity 0.15s, background-color 0.15s;
    }
    .toolbar-icon-btn:hover {
      opacity: 1;
      background-color: var(--vscode-hover-background);
    }
    /*
     * Shrinkable so a narrow composer truncates the label instead of pushing
     * the toolbar (and the whole panel) wider. The title attribute on each
     * trigger keeps the full value reachable on hover.
     *
     * max-width is load-bearing: as a form control a button is sized by its
     * max-content width and ignores flex shrinking, so without it the button
     * overflows its (already narrower) flex parent and paints on top of the
     * next sibling — the label never gets to ellipsize either.
     */
    .toolbar-tag-btn {
      display: flex;
      align-items: center;
      gap: 4px;
      min-width: 0;
      max-width: 100%;
      overflow: hidden;
      height: 26px;
      padding: 0 8px;
      border: 1px solid var(--vscode-border-color);
      border-radius: 6px;
      background: transparent;
      color: var(--vscode-foreground);
      cursor: pointer;
      font-size: 12px;
      opacity: 0.7;
      white-space: nowrap;
      transition: opacity 0.15s, background-color 0.15s;
    }
    .toolbar-tag-btn > svg {
      flex-shrink: 0;
    }
    .toolbar-tag-btn > span {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .toolbar-tag-btn:hover {
      opacity: 1;
      background-color: var(--vscode-hover-background);
    }
    .send-button {
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      width: 28px;
      height: 28px;
      border: none;
      border-radius: 6px;
      background-color: var(--vscode-primary-background);
      color: var(--vscode-primary-foreground);
      cursor: pointer;
      transition: background-color 0.15s;
    }
    .send-button:hover:not(:disabled) {
      background-color: var(--vscode-button-hoverBackground);
    }
    .send-button:disabled {
      opacity: 0.4;
      cursor: not-allowed;
    }
    .agent-selector {
      position: relative;
      min-width: 0;
      flex-shrink: 1;
    }
    .agent-label {
      display: flex;
      align-items: center;
      gap: 4px;
      min-width: 0;
      height: 26px;
      padding: 0 8px;
      color: var(--vscode-foreground);
      font-size: 12px;
      opacity: 0.55;
      user-select: none;
      cursor: default;
    }
    .agent-label > svg {
      flex-shrink: 0;
    }
    .agent-label > span {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .agent-dropdown {
      position: absolute;
      bottom: 100%;
      left: 0;
      margin-bottom: 4px;
      min-width: 300px;
      /* Placement directive shrinks this to the room actually left above the
         composer; the value here is only the upper bound / pre-measure default. */
      max-height: min(420px, 60vh);
      background-color: var(--vscode-dropdown-background);
      border: 1px solid var(--vscode-dropdown-border, #e0e0e0);
      border-radius: 8px;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
      z-index: 1000;
      overflow-y: auto;
      overscroll-behavior: contain;
    }
    .agent-option {
      display: flex;
      flex-direction: column;
      width: 100%;
      padding: 10px 14px;
      border: none;
      background: transparent;
      color: var(--vscode-foreground);
      cursor: pointer;
      text-align: left;
      transition: background-color 0.15s;
    }
    .agent-option:hover {
      background-color: var(--vscode-hover-background);
    }
    .agent-option.active {
      background-color: var(--vscode-hover-background);
    }
    /* 下拉底部的安装入口与列表项之间的分隔线 */
    .agent-dropdown-divider {
      height: 1px;
      margin: 4px 0;
      background-color: var(--vscode-dropdown-border, #e0e0e0);
    }
    .agent-option-action .agent-name {
      font-weight: 600;
    }
    .agent-name {
      font-size: 13px;
      font-weight: 500;
      color: var(--vscode-foreground);
    }
    .agent-desc {
      font-size: 11px;
      opacity: 0.6;
      margin-top: 2px;
      color: var(--vscode-descriptionForeground);
    }
    .mode-selector {
      position: relative;
      min-width: 0;
    }
    .mode-dropdown {
      position: absolute;
      bottom: 100%;
      left: 0;
      margin-bottom: 4px;
      min-width: 200px;
      /* Upped/lowered by the placement directive; see .agent-dropdown. */
      max-height: min(360px, 60vh);
      background-color: var(--vscode-dropdown-background);
      border: 1px solid var(--vscode-dropdown-border, #e0e0e0);
      border-radius: 8px;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
      z-index: 1000;
      overflow-y: auto;
      overscroll-behavior: contain;
    }
    .mode-option {
      display: flex;
      align-items: center;
      gap: 8px;
      width: 100%;
      padding: 8px 12px;
      border: none;
      background: transparent;
      color: var(--vscode-dropdown-foreground);
      cursor: pointer;
      text-align: left;
      transition: background-color 0.15s;
    }
    .mode-option:hover {
      background-color: var(--vscode-hover-background);
    }
    .mode-option.active {
      background-color: var(--vscode-hover-background);
    }
    .mode-info {
      display: flex;
      flex-direction: column;
    }
    .mode-name {
      font-size: 13px;
      font-weight: 500;
    }
    .mode-desc {
      font-size: 11px;
      opacity: 0.6;
      margin-top: 1px;
      color: var(--vscode-descriptionForeground);
    }
    /* Long "<vendor>/<model>" ids take the truncation first. */
    .model-selector {
      position: relative;
      min-width: 0;
      flex-shrink: 3;
    }
    .model-dropdown {
      position: absolute;
      bottom: 100%;
      left: 0;
      margin-bottom: 4px;
      /* Upped/lowered by the placement directive; see .agent-dropdown. */
      max-height: 400px;
      min-width: 200px;
      background-color: var(--vscode-dropdown-background);
      border: 1px solid var(--vscode-dropdown-border, #e0e0e0);
      border-radius: 8px;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
      z-index: 1000;
      overscroll-behavior: contain;
    }
    .model-option {
      display: flex;
      align-items: center;
      gap: 8px;
      width: 100%;
      padding: 8px 12px;
      border: none;
      background: transparent;
      color: var(--vscode-dropdown-foreground);
      cursor: pointer;
      text-align: left;
      transition: background-color 0.15s;
    }
    .model-option:hover {
      background-color: var(--vscode-hover-background);
    }
    .model-option.active {
      background-color: var(--vscode-hover-background);
    }
    .model-info {
      display: flex;
      flex-direction: column;
    }
    .model-name {
      font-size: 13px;
      font-weight: 500;
    }
    .model-desc {
      font-size: 11px;
      opacity: 0.6;
      margin-top: 1px;
      color: var(--vscode-descriptionForeground);
    }
    .mcp-selector {
      position: relative;
      min-width: 0;
      flex-shrink: 2;
    }
    .mcp-dropdown {
      position: absolute;
      bottom: 100%;
      left: 0;
      margin-bottom: 4px;
      min-width: 250px;
      max-height: 300px;
      overflow-y: auto;
      overscroll-behavior: contain;
      background-color: var(--vscode-dropdown-background);
      border: 1px solid var(--vscode-dropdown-border, #e0e0e0);
      border-radius: 8px;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
      z-index: 1000;
    }
    .mcp-option {
      display: flex;
      align-items: center;
      gap: 8px;
      width: 100%;
      padding: 8px 12px;
      border: none;
      background: transparent;
      color: var(--vscode-dropdown-foreground);
      cursor: pointer;
      text-align: left;
      transition: background-color 0.15s;
    }
    .mcp-option:hover {
      background-color: var(--vscode-hover-background);
    }
    .mcp-option.selected {
      background-color: var(--vscode-hover-background);
    }
    .mcp-checkbox {
      width: 14px;
      height: 14px;
      flex-shrink: 0;
      accent-color: var(--vscode-primary-background);
    }
    .mcp-info {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }
    .mcp-name {
      font-size: 13px;
      font-weight: 500;
    }
    .mcp-desc {
      font-size: 11px;
      opacity: 0.6;
      margin-top: 1px;
      color: var(--vscode-descriptionForeground);
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .mcp-type {
      font-size: 10px;
      padding: 1px 4px;
      border-radius: 3px;
      background-color: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
      margin-left: auto;
      flex-shrink: 0;
    }
    .mcp-empty {
      padding: 12px 14px;
      font-size: 12px;
      opacity: 0.5;
      text-align: center;
      color: var(--vscode-descriptionForeground);
    }
    .mcp-divider {
      height: 1px;
      margin: 4px 0;
      background-color: var(--vscode-dropdown-border);
    }
    .mcp-action {
      display: flex;
      align-items: center;
      gap: 8px;
      width: 100%;
      padding: 8px 14px;
      border: none;
      background: transparent;
      color: var(--vscode-foreground);
      cursor: pointer;
      text-align: left;
      font-size: 13px;
      transition: background-color 0.15s;
    }
    .mcp-action:hover {
      background-color: var(--vscode-hover-background);
    }
    .project-selector {
      position: relative;
      min-width: 0;
    }
    .project-dropdown {
      position: absolute;
      bottom: 100%;
      left: 0;
      margin-bottom: 4px;
      min-width: 250px;
      max-height: 300px;
      overflow-y: auto;
      overscroll-behavior: contain;
      background-color: var(--vscode-dropdown-background);
      border: 1px solid var(--vscode-dropdown-border, #e0e0e0);
      border-radius: 8px;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
      z-index: 1000;
    }
    .project-option {
      display: flex;
      flex-direction: column;
      width: 100%;
      padding: 10px 14px;
      border: none;
      background: transparent;
      color: var(--vscode-foreground);
      cursor: pointer;
      text-align: left;
      transition: background-color 0.15s;
    }
    .project-option:hover {
      background-color: var(--vscode-hover-background);
    }
    .project-option.active {
      background-color: var(--vscode-hover-background);
    }
    .project-option.active .project-name {
      color: var(--vscode-foreground);
    }
    .project-option.active .project-path {
      color: var(--vscode-descriptionForeground);
      opacity: 1;
    }
    .project-option.active .project-check {
      color: var(--vscode-primary-background);
    }
    .project-option .project-name {
      font-size: 13px;
      font-weight: 500;
      color: var(--vscode-foreground);
    }
    .project-option .project-path {
      font-size: 11px;
      opacity: 0.6;
      margin-top: 2px;
      color: var(--vscode-descriptionForeground);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .project-check {
      margin-left: auto;
      flex-shrink: 0;
      color: var(--vscode-terminal-ansiGreen);
    }
    .project-divider {
      height: 1px;
      margin: 4px 0;
      background-color: var(--vscode-dropdown-border);
    }
    .project-action {
      display: flex;
      align-items: center;
      gap: 8px;
      width: 100%;
      padding: 8px 14px;
      border: none;
      background: transparent;
      color: var(--vscode-foreground);
      cursor: pointer;
      text-align: left;
      font-size: 13px;
      transition: background-color 0.15s;
    }
    .project-action:hover {
      background-color: var(--vscode-hover-background);
    }
    .slash-command-menu {
      position: absolute;
      bottom: 100%;
      left: 0;
      right: 0;
      margin-bottom: 4px;
      /* Upped/lowered by the placement directive; see .agent-dropdown. */
      max-height: 350px;
      overflow-y: auto;
      overscroll-behavior: contain;
      background-color: var(--vscode-dropdown-background);
      border: 1px solid var(--vscode-dropdown-border, #e0e0e0);
      border-radius: 8px;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
      z-index: 1000;
    }
    .slash-command-item {
      display: flex;
      flex-direction: column;
      width: 100%;
      padding: 8px 12px;
      border: none;
      background: transparent;
      color: var(--vscode-foreground);
      cursor: pointer;
      text-align: left;
      transition: background-color 0.1s;
    }
    .slash-command-item:hover {
      background-color: var(--vscode-hover-background);
    }
    .slash-command-item.active {
      background-color: var(--vscode-hover-background);
    }
    .slash-command-item.active .slash-command-desc {
      color: var(--vscode-descriptionForeground);
      opacity: 1;
    }
    .slash-command-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      width: 100%;
    }
    .slash-command-name {
      font-size: 13px;
      font-weight: 500;
      color: var(--vscode-foreground);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .slash-command-badge {
      flex-shrink: 0;
      font-size: 10px;
      font-weight: 400;
      line-height: 1.4;
      padding: 1px 5px;
      border-radius: 3px;
      background-color: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
    }
    .slash-command-item.active .slash-command-badge {
      background-color: var(--vscode-primary-background);
      color: var(--vscode-primary-foreground);
    }
    .slash-command-desc {
      font-size: 11px;
      opacity: 0.6;
      margin-top: 2px;
      color: var(--vscode-descriptionForeground);
    }
    .slash-command-empty {
      padding: 8px 12px;
      font-size: 12px;
      opacity: 0.5;
      color: var(--vscode-descriptionForeground);
    }
    /*
     * Popup menus open upwards by default (the composer sits at the bottom of
     * the panel). The placement directive flips them below the trigger when the
     * panel is too short to fit them above, so they are never cut off at the
     * panel's top edge.
     */
    .slash-command-menu[data-placement='bottom'],
    .agent-dropdown[data-placement='bottom'],
    .mode-dropdown[data-placement='bottom'],
    .model-dropdown[data-placement='bottom'],
    .mcp-dropdown[data-placement='bottom'],
    .project-dropdown[data-placement='bottom'] {
      top: 100%;
      bottom: auto;
      margin-top: 4px;
      margin-bottom: 0;
    }
    /*
     * Horizontal counterpart: a menu whose trigger sits too close to the right
     * edge to fit it grows leftwards instead, so opening it can never widen the
     * panel. The directive also caps the width to the room left on that side.
     */
    .agent-dropdown[data-h-align='right'],
    .mode-dropdown[data-h-align='right'],
    .model-dropdown[data-h-align='right'],
    .mcp-dropdown[data-h-align='right'],
    .project-dropdown[data-h-align='right'] {
      left: auto;
      right: 0;
    }
  `]
})
export class AcpChatInputComponent {
  protected acpService = inject(AcpService);
  private readonly sseService = inject(AcpSseService);
  private readonly notification = inject(NotificationService);
  private readonly skillService = inject(SkillService);
  private readonly platformId = inject(PLATFORM_ID);
  private readonly localServer = inject(LocalServerService);
  private readonly translations = inject(TranslationService);
  protected readonly translationRevisionSignal = this.translations.revision;
  /** 项目选择入口只在 agent-first 渲染（content-first 下项目由内容区/文档侧决定） */
  protected readonly layoutService = inject(LayoutService);

  @ViewChild('messageInput') private messageInput!: ElementRef;
  @ViewChild('fileInput') private fileInput!: ElementRef<HTMLInputElement>;
  readonly filePicker = viewChild(FilePickerDialogComponent);

  inputValue = signal<string>('');
  errorMessage = signal<ChatInputError | null>(null);
  attachments = signal<AttachmentEntry[]>([]);
  isDragOver = signal<boolean>(false);
  showLinkInput = signal<boolean>(false);
  linkName = signal<string>('');
  linkUri = signal<string>('');
  showAgentDropdown = signal<boolean>(false);
  showModeDropdown = signal<boolean>(false);
  showModelDropdown = signal<boolean>(false);
  showProjectDropdown = signal<boolean>(false);
  showMcpDropdown = signal<boolean>(false);
  selectedIndex = signal<number>(0);
  agentSelectedIndex = signal<number>(0);
  modeSelectedIndex = signal<number>(0);
  modelSelectedIndex = signal<number>(0);
  projectSelectedIndex = signal<number>(0);
  mcpServers = signal<McpServerOption[]>([]);
  selectedMcpServers = signal<Set<string>>(new Set());

  readonly modeConfig = computed(() => {
    const options = this.acpService.sessionState().configOptions;
    return options?.find(o => o.category === 'mode' && o.type === 'select') ?? null;
  });

  readonly currentModeLabel = computed(() => {
    const config = this.modeConfig();
    if (!config) return '';
    const option = config.options?.find(o => o.value === config.currentValue);
    return option?.name ?? String(config.currentValue ?? '');
  });

  readonly modelConfig = computed(() => {
    const options = this.acpService.sessionState().configOptions;
    return options?.find(o => o.category === 'model' && o.type === 'select') ?? null;
  });

  readonly currentModelLabel = computed(() => {
    const config = this.modelConfig();
    if (!config) return '';
    const option = config.options?.find(o => o.value === config.currentValue);
    return option?.name ?? String(config.currentValue ?? '');
  });

  readonly currentProjectName = computed(() => {
    const path = this.acpService.selectedProjectPath();
    if (!path) return '';
    const project = this.acpService.projects().find(p => p.path === path);
    return project?.name ?? path.split(/[/\\]/).pop() ?? '';
  });

  readonly filteredCommands = computed(() => {
    this.translationRevisionSignal();
    const text = this.inputValue();
    if (!text.startsWith('/')) return [];
    const query = text.slice(1).toLowerCase();
    const skillNames = new Set(this.skillService.skills().map(s => s.name.toLowerCase()));
    const skillCommands = this.skillService.skills()
      .filter(s => s.name.toLowerCase().includes(query))
      .map(s => ({
        name: s.name,
        description: s.description || this.translations.translate('acp.input.skill'),
        source: 'client' as const,
      }));
    const agentCommands = this.acpService.availableCommands()
      .filter(cmd => cmd.name.toLowerCase().includes(query) && !skillNames.has(cmd.name.toLowerCase()))
      .map(cmd => ({ ...cmd, source: 'command' as const }));
    return [...skillCommands, ...agentCommands];
  });

  readonly showSlashMenu = computed(() => {
    return this.inputValue().startsWith('/') && this.filteredCommands().length > 0;
  });

  /**
   * Theme-generation scenario is derived from the input content (not from
   * `pendingSlashCommand`, which is cleared on the first edit) so the UI
   * stays visible while the user composes the prompt.
   */
  readonly isThemeScenario = computed(() => {
    const match = this.inputValue().trim().match(/^\/([^\s]+)/);
    return match?.[1] === THEME_SKILL_NAME;
  });

  readonly chatPlaceholder = computed(() => {
    this.translationRevisionSignal();
    return this.translations.translate(this.isThemeScenario()
      ? 'acp.input.themePlaceholder'
      : 'acp.input.promptPlaceholder');
  });

  /** Style seeds powering the one-click suggestion chips. */
  readonly themeSeeds: readonly ThemePromptSeed[] = THEME_PROMPT_SEEDS;

  // ── Chips library panel (Theme-generator scenario) ────────────────
  readonly showChipsLibrary = signal(false);
  readonly activeChipCategoryId = signal<string>('all');
  readonly chipCategories: readonly ThemeChipCategory[] = THEME_CHIP_CATEGORIES;

  protected themeSeedLabelKey(label: string): string {
    return `acp.input.themeSeeds.${this.themeLabelId(label)}`;
  }

  protected themeCategoryLabelKey(id: string): string {
    return `acp.input.themeCategories.${id}`;
  }

  protected themeChipLabelKey(label: string): string {
    return `acp.input.themeChips.${this.themeLabelId(label)}`;
  }

  private themeLabelId(label: string): string {
    return label.toLowerCase().replace(/\s+/g, '-');
  }

  /** Chips shown in the panel grid: everything for "all", else one category. */
  readonly visibleLibraryChips = computed<readonly ThemeChip[]>(() => {
    const id = this.activeChipCategoryId();
    if (id === 'all') return FLAT_THEME_CHIPS;
    return this.chipCategories.find(c => c.id === id)?.chips ?? FLAT_THEME_CHIPS;
  });

  readonly showAgentDisconnectedWarning = computed(() => {
    const s = this.acpService.sessionState();
    return s.isConnected && !s.agentConnected;
  });

  readonly mcpServerLabel = computed(() => {
    this.translationRevisionSignal();
    const selected = this.selectedMcpServers();
    if (selected.size === 0) return this.translations.translate('acp.input.mcpServers');
    if (selected.size === 1) {
      const name = Array.from(selected)[0];
      return name.length > 16 ? name.slice(0, 14) + '…' : name;
    }
    return this.translations.translate('acp.input.serverCount', { count: selected.size });
  });

  protected setTranslatedError(key: string, params?: TranslationParams): void {
    this.errorMessage.set({ kind: 'translation', key, params });
  }

  protected setMessageError(message: string): void {
    this.errorMessage.set({ kind: 'message', message });
  }

  constructor() {
    this.loadMcpServers();
    this.skillService.refresh().catch(() => {});
    // Slash command requested from outside (e.g. Settings → Appearance) → write it
    // into the input. The pending value is kept until the user edits or sends the
    // text, so a chat input recreated while switching panels re-applies it too.
    effect(() => {
      const cmd = this.acpService.pendingSlashCommand();
      if (!cmd) return;
      this.fillSlashCommand(cmd);
    });
    // Leaving the theme scenario (send, prefix deleted, …) → close the panel
    // so re-entering it does not resurrect a stale open state.
    effect(() => {
      if (!this.isThemeScenario()) this.showChipsLibrary.set(false);
    });
    // Switching sessions replaces the transcript under the ↑/↓ history index;
    // drop the browsing state so it cannot recall a prompt from another chat.
    effect(() => {
      const sessionId = this.acpService.sessionState().sessionId;
      if (sessionId === this.historySessionId) return;
      this.historySessionId = sessionId;
      this.resetHistoryNavigation();
    });
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    const target = event.target as HTMLElement;
    if (!target.closest('.agent-selector')) {
      this.showAgentDropdown.set(false);
    }
    if (!target.closest('.mode-selector')) {
      this.showModeDropdown.set(false);
    }
    if (!target.closest('.model-selector')) {
      this.showModelDropdown.set(false);
    }
    if (!target.closest('.project-selector')) {
      this.showProjectDropdown.set(false);
    }
    if (!target.closest('.mcp-selector')) {
      this.showMcpDropdown.set(false);
    }
    // Clicks outside the scenario bar / chips dialog dismiss the panel; clicks
    // inside the dialog (category buttons, chips) must keep it open.
    if (!target.closest('.theme-scenario-bar') && !target.closest('.ast-modal')) {
      this.showChipsLibrary.set(false);
    }
  }

  @HostListener('document:keydown.escape')
  onEscapeKey(): void {
    this.showChipsLibrary.set(false);
  }

  loadMcpServers(): void {
    // SSR: Node's fetch rejects relative URLs; the browser re-runs this on hydration.
    if (!isPlatformBrowser(this.platformId)) return;

    fetch(`${this.localServer.getBaseUrl()}/api/mcp/servers`)
      .then(res => res.json())
      .then(data => {
        const servers = (data.servers || []).map((s: any) => ({
          name: s.name,
          type: s.type,
          description: s.description || '',
        }));
        this.mcpServers.set(servers);
      })
      .catch(err => {
        console.error('[ACP Chat] Failed to load MCP servers:', err);
      });
  }

  toggleMcpDropdown(event: MouseEvent): void {
    event.stopPropagation();
    const opening = !this.showMcpDropdown();
    this.showMcpDropdown.set(opening);
    if (opening) {
      this.loadMcpServers();
    }
  }

  toggleMcpServer(name: string): void {
    this.selectedMcpServers.update(set => {
      const next = new Set(set);
      if (next.has(name)) {
        next.delete(name);
      } else {
        next.add(name);
      }
      // Sync to AcpService for load/resume sessions
      this.acpService.selectedMcpServers.set(Array.from(next));
      return next;
    });
  }

  isMcpServerSelected(name: string): boolean {
    return this.selectedMcpServers().has(name);
  }

  toggleAgentDropdown(event: MouseEvent): void {
    event.stopPropagation();
    const opening = !this.showAgentDropdown();
    this.showAgentDropdown.set(opening);
    if (opening) {
      const idx = this.acpService.installedAgents().findIndex(a => a.id === this.acpService.selectedAgent()?.id);
      this.agentSelectedIndex.set(idx >= 0 ? idx : 0);
    }
  }

  /** Agent name for the dropdown rows, with a trailing Windows shim
   *  extension stripped (e.g. `opencode.cmd` -> `opencode`). */
  agentDisplayName(agent: AgentConfig): string {
    return stripShimExtension(agent.name);
  }

  /** Selected agent's display name; empty when none is selected. */
  selectedAgentName(): string {
    const agent = this.acpService.selectedAgent();
    return agent ? stripShimExtension(agent.name) : '';
  }

  selectAgent(agent: AgentConfig): void {
    this.acpService.selectedAgent.set(agent);
    this.showAgentDropdown.set(false);
    this.messageInput?.nativeElement?.focus();
  }

  // --- 安装 agent（与 Settings → Agents 相同的两个入口） ----------------------

  /** ACP Registry 安装对话框可见性。 */
  readonly registryDialogVisible = signal(false);
  /** "Add Agent From Disk" 对话框可见性（与 Settings 页同一个对话框组件）。 */
  readonly diskDialogVisible = signal(false);
  /** 正在安装的 agent id（对话框按钮态 + 去重）。 */
  readonly installingAgentIds = signal<string[]>([]);
  /** 已安装 agent id（对话框隐藏对应按钮）。 */
  protected readonly installedAgentIds = computed(() => this.acpService.installedAgents().map(a => a.id));

  /** 打开 ACP Registry 安装对话框（下拉菜单入口，与 Settings 一致）。 */
  openRegistryDialog(): void {
    this.showAgentDropdown.set(false);
    this.registryDialogVisible.set(true);
  }

  closeRegistryDialog(): void {
    this.registryDialogVisible.set(false);
  }

  onRegistryAgentInstall(agent: AcpRegistryAgent): void {
    void this.startAgentInstall({
      id: agent.id,
      name: agent.name,
      command: agent.id,
      description: agent.description,
      source: 'registry',
      version: agent.version,
      installed: false,
      distribution: (agent as any).distribution,
    });
  }

  /**
   * 从磁盘添加 agent：与 Settings 页一致，打开 "Add Agent From Disk" 对话框
   * （路径 / Display Name / Arguments 一次填完），确认后走安装 job。
   */
  onAddAgentFromDisk(): void {
    this.showAgentDropdown.set(false);
    this.diskDialogVisible.set(true);
  }

  closeDiskDialog(): void {
    this.diskDialogVisible.set(false);
  }

  /** 磁盘对话框确认：把表单内容转成 disk 源 agent 配置并安装。 */
  async onDiskAgentConfirmed(request: AddDiskAgentRequest): Promise<void> {
    this.diskDialogVisible.set(false);

    if (request.editing) {
      // 本组件只在新增模式打开该对话框；编辑/删除入口在 Settings 页。
      try {
        await this.sseService.updateDiskAgent(request.id, {
          name: request.name,
          command: request.command,
          args: request.args,
          env: request.env,
          description: request.description,
        });
        this.notification.showNotification(this.translations.translate(
          'acp.input.notifications.agentUpdated',
          { name: request.name },
        ), 'success');
        await this.acpService.loadInstalledAgents();
      } catch (error) {
        this.notification.showNotification(this.translations.translate(
          'acp.input.notifications.agentUpdateFailed',
          { error: (error as Error).message },
        ), 'error');
      }
      return;
    }

    await this.startAgentInstall({
      id: request.id,
      name: request.name,
      command: request.command,
      args: request.args,
      env: request.env,
      description: request.description,
      source: 'disk',
      installed: false,
    });
  }

  /** 启动后端安装 job 并轮询至结束；成功后自动选中新 agent。 */
  private async startAgentInstall(config: AgentConfig & { distribution?: any }): Promise<void> {
    if (this.installingAgentIds().includes(config.id)) return;
    this.installingAgentIds.update(ids => [...ids, config.id]);
    try {
      let job = await this.sseService.startAgentInstall(config);
      while (job.status === 'running') {
        await new Promise(resolve => setTimeout(resolve, 1500));
        job = await this.sseService.getAgentInstallJob(job.id);
      }
      if (job.status === 'succeeded') {
        this.notification.showNotification(this.translations.translate(
          'acp.input.notifications.agentInstalled',
          { name: config.name },
        ), 'success');
        // 等状态推送/列表刷新落定后自动选中新 agent，装完即可用。
        await this.acpService.loadInstalledAgents();
        const fresh = this.acpService.installedAgents().find(a => a.id === config.id);
        if (fresh) this.selectAgent(fresh);
      } else {
        this.notification.showNotification(job.error ?? this.translations.translate(
          'acp.input.notifications.agentInstallFailed',
          { name: config.name },
        ), 'error');
      }
    } catch (error) {
      this.notification.showNotification(this.translations.translate(
        'acp.input.notifications.agentInstallError',
        { error: (error as Error).message },
      ), 'error');
    } finally {
      this.installingAgentIds.update(ids => ids.filter(id => id !== config.id));
    }
  }

  toggleModeDropdown(event: MouseEvent): void {
    event.stopPropagation();
    const opening = !this.showModeDropdown();
    this.showModeDropdown.set(opening);
    if (opening) {
      const config = this.modeConfig();
      if (config?.options) {
        const idx = config.options.findIndex(o => o.value === config.currentValue);
        this.modeSelectedIndex.set(idx >= 0 ? idx : 0);
      }
    }
  }

  selectMode(event: Event, value: string): void {
    event.stopPropagation();
    const config = this.modeConfig();
    if (config && config.currentValue !== value) {
      this.acpService.setConfigOption(config.id, 'id', value);
    }
    this.showModeDropdown.set(false);
    this.messageInput?.nativeElement?.focus();
  }

  toggleModelDropdown(event: MouseEvent): void {
    event.stopPropagation();
    const opening = !this.showModelDropdown();
    this.showModelDropdown.set(opening);
    if (opening) {
      const config = this.modelConfig();
      if (config?.options) {
        const idx = config.options.findIndex(o => o.value === config.currentValue);
        this.modelSelectedIndex.set(idx >= 0 ? idx : 0);
      }
    }
  }

  selectModel(event: Event, value: string): void {
    event.stopPropagation();
    const config = this.modelConfig();
    if (config && config.currentValue !== value) {
      this.acpService.setConfigOption(config.id, 'id', value);
    }
    this.showModelDropdown.set(false);
    this.messageInput?.nativeElement?.focus();
  }

  toggleProjectDropdown(event: MouseEvent): void {
    event.stopPropagation();
    const opening = !this.showProjectDropdown();
    this.showProjectDropdown.set(opening);
    if (opening) {
      const projects = this.acpService.projects();
      const currentPath = this.acpService.selectedProjectPath();
      const idx = projects.findIndex(p => p.path === currentPath);
      this.projectSelectedIndex.set(idx >= 0 ? idx : 0);
    }
  }

  async selectProject(project: ProjectInfo): Promise<void> {
    await this.acpService.saveSelectedProject(project.path);
    this.showProjectDropdown.set(false);
    this.messageInput?.nativeElement?.focus();
  }

  async clearProject(): Promise<void> {
    await this.acpService.saveSelectedProject(null);
    await this.acpService.saveSelectedSessionId(null);
    this.showProjectDropdown.set(false);
    this.messageInput?.nativeElement?.focus();
  }

  openFolderPicker(): void {
    const picker = this.filePicker();
    if (picker) {
      picker.openFolderPicker();
    }
  }

  async onFolderSelected(result: { path: string; kind: 'folder' | 'file' }): Promise<void> {
    if (result.kind !== 'folder') return;

    const path = result.path;
    const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
    const name = parts[parts.length - 1] || '';

    if (!name) return;

    try {
      await this.acpService.addProject(name, path);
      await this.acpService.saveSelectedProject(path);
    } catch (error: any) {
      console.error('[ACP Chat] Failed to add project:', error?.message || error);
      this.setTranslatedError('acp.input.errors.projectAddFailed', {
        error: error?.message || this.translations.translate('acp.input.errors.unknown'),
      });
    }
    this.showProjectDropdown.set(false);
    this.messageInput?.nativeElement?.focus();
  }

  // ============================================================================
  // Attachments
  // ============================================================================

  openFilePicker(): void {
    this.fileInput?.nativeElement?.click();
  }

  async onFilesSelected(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    await this.addFiles(files);
  }

  onDragOver(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.isDragOver.set(true);
  }

  onDragLeave(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.isDragOver.set(false);
  }

  async onDrop(event: DragEvent): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    this.isDragOver.set(false);
    const files = Array.from(event.dataTransfer?.files ?? []);
    await this.addFiles(files);
  }

  async onPaste(event: ClipboardEvent): Promise<void> {
    const items = Array.from(event.clipboardData?.items ?? []);
    const files = items
      .filter(item => item.kind === 'file')
      .map(item => item.getAsFile())
      .filter((file): file is File => !!file);
    if (files.length === 0) return;
    event.preventDefault();
    await this.addFiles(files);
  }

  private async addFiles(files: File[]): Promise<void> {
    for (const file of files) {
      if (file.size > MAX_FILE_SIZE) {
        this.setTranslatedError('acp.input.errors.fileTooLarge', { name: file.name });
        continue;
      }
      try {
        const entry = await this.fileToAttachment(file);
        if (entry) {
          this.attachments.update(list => [...list, entry]);
        }
      } catch (error) {
        console.error('[ACP Chat] Failed to attach file:', file.name, error);
        this.setTranslatedError('acp.input.errors.fileAttachFailed', { name: file.name });
      }
    }
  }

  /**
   * Maps a local file to an ACP ContentBlock based on its MIME type.
   * image/* → ImageContent, audio/* → AudioContent, text/* → EmbeddedResource(text),
   * everything else → EmbeddedResource(blob).
   */
  private async fileToAttachment(file: File): Promise<AttachmentEntry | null> {
    const mimeType = file.type || 'application/octet-stream';
    const id = uuid();
    const uri = `file:///${file.name}`;

    if (mimeType.startsWith('image/')) {
      if (!this.supports('image')) {
        this.setTranslatedError('acp.input.errors.unsupportedImage');
        return null;
      }
      const base64 = await this.readFileAsBase64(file);
      return {
        id, name: file.name, size: file.size, mimeType, kind: 'image',
        preview: `data:${mimeType};base64,${base64}`,
        block: { type: 'image', data: base64, mimeType },
      };
    }

    if (mimeType.startsWith('audio/')) {
      if (!this.supports('audio')) {
        this.setTranslatedError('acp.input.errors.unsupportedAudio');
        return null;
      }
      const base64 = await this.readFileAsBase64(file);
      return {
        id, name: file.name, size: file.size, mimeType, kind: 'audio',
        block: { type: 'audio', data: base64, mimeType },
      };
    }

    if (mimeType.startsWith('text/') || TEXT_MIME_TYPES.has(mimeType)) {
      if (!this.supports('embeddedContext')) {
        this.setTranslatedError('acp.input.errors.unsupportedResources');
        return null;
      }
      const text = await this.readFileAsText(file);
      return {
        id, name: file.name, size: file.size, mimeType, kind: 'text',
        block: { type: 'resource', resource: { uri, text, mimeType } },
      };
    }

    // Binary blob → embedded resource with base64 data
    if (!this.supports('embeddedContext')) {
      this.setTranslatedError('acp.input.errors.unsupportedResources');
      return null;
    }
    const blob = await this.readFileAsBase64(file);
    return {
      id, name: file.name, size: file.size, mimeType, kind: 'blob',
      block: { type: 'resource', resource: { uri, blob, mimeType } },
    };
  }

  private supports(cap: 'image' | 'audio' | 'embeddedContext'): boolean {
    const caps = this.acpService.sessionState().promptCapabilities;
    // Unknown capabilities: allow (agent rejects unsupported types at prompt time)
    if (!caps) return true;
    return caps[cap] === true;
  }

  private readFileAsText(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(file);
    });
  }

  private readFileAsBase64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result);
        resolve(result.split(',')[1] ?? result);
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }

  removeAttachment(id: string): void {
    this.attachments.update(list => list.filter(att => att.id !== id));
  }

  openLinkInput(): void {
    this.showLinkInput.set(true);
    this.linkName.set('');
    this.linkUri.set('');
    this.messageInput?.nativeElement?.focus();
  }

  confirmResourceLink(): void {
    const uri = this.linkUri().trim();
    if (!uri) return;
    const name = this.linkName().trim() || uri.split('/').pop() || uri;
    this.attachments.update(list => [...list, {
      id: uuid(),
      name,
      size: 0,
      mimeType: '',
      kind: 'link',
      block: { type: 'resource_link', uri, name },
    }]);
    this.showLinkInput.set(false);
    this.linkUri.set('');
    this.linkName.set('');
    this.messageInput?.nativeElement?.focus();
  }

  async sendMessage(): Promise<void> {
    const rawText = this.inputValue().trim();
    const attachments = this.attachments();
    if ((!rawText && attachments.length === 0) || this.acpService.isCurrentSessionProcessing() || this.acpService.hasActiveQuestions()) {
      return;
    }

    this.errorMessage.set(null);
    this.acpService.pendingSlashCommand.set(null);
    this.inputValue.set('');
    this.resetHistoryNavigation();

    const textarea = this.messageInput?.nativeElement;
    if (textarea) {
      textarea.style.height = 'auto';
    }

    // Expand leading local skill (/name ...) into its content for the agent
    const text = await this.expandSkillText(rawText);

    // Build content blocks
    const content: ContentBlock[] = [];
    if (text) {
      content.push({ type: 'text', text });
    }
    for (const att of attachments) {
      content.push(att.block);
    }

    // Add user message immediately for instant visual feedback (show raw input, not expanded skill)
    const nonTextBlocks = content.filter(b => b.type !== 'text');
    const userMessageId = this.acpService.addUserMessage(
      rawText,
      nonTextBlocks.length > 0 ? nonTextBlocks : undefined
    );
    const isCompactCommand = attachments.length === 0 && /^\/compact(?:\s|$)/i.test(text);

    // Set a provisional session title early so task/session record creation
    // can use it for the fresh session; it is replaced once the agent's (LLM)
    // title arrives.
    if (this.acpService.isNewSession() && !this.acpService.sessionState().title && rawText) {
      this.acpService.setProvisionalTitle();
    }

    try {
      const isNewSession = this.acpService.isNewSession();
      if (isNewSession) {
        const cwd = this.acpService.selectedProjectPath() || undefined;
        const selectedNames = Array.from(this.selectedMcpServers());
        const mcpServersPayload = selectedNames.length > 0 ? selectedNames : undefined;
        await this.acpService.ensureChatSession(cwd, mcpServersPayload);
      }
      if (isCompactCommand) {
        this.acpService.markCompactCommandPending(userMessageId);
      }
      await this.acpService.sendPrompt(content);
      this.attachments.set([]);
    } catch (error) {
      if (isCompactCommand) {
        this.acpService.clearCompactCommandPending(userMessageId);
      }
      console.error('[ACP Chat] Failed to send message:', error);
      this.setMessageError(error instanceof Error ? error.message : String(error));
    }
  }

  stopGeneration(): void {
    this.acpService.cancel();
  }

  /**
   * If the message starts with a local skill slash (`/name ...`), replace the
   * leading token with the skill's content. ACP native commands are left as-is.
   *
   * Skills installed from a catalog may carry supporting files (references/,
   * assets/); those are inlined as an appendix so the agent can read them
   * without filesystem access. The appendix is capped so a single skill cannot
   * blow up the prompt.
   */
  private async expandSkillText(text: string): Promise<string> {
    if (!text.startsWith('/')) return text;
    const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
    if (!match) return text;
    const skill = this.skillService.getByName(match[1]);
    if (!skill) return text;

    let body = skill.content;
    const files = await this.skillService.loadFiles(skill.name);
    const appendix = this.renderSupportingFiles(files);
    if (appendix) body = `${body}\n${appendix}`;

    const rest = (match[2] || '').trim();
    return rest ? `${body}\n\n${rest}` : body;
  }

  /** 附属文件附录的总大小上限（字符）。 */
  private static readonly SUPPORTING_FILES_CHAR_BUDGET = 200_000;

  /** 把附属文件渲染成附录（路径标题 + fenced block），超出预算即截断。 */
  private renderSupportingFiles(files: Record<string, string>): string {
    const entries = Object.entries(files);
    if (entries.length === 0) return '';

    const parts: string[] = ['\n---\n## Supporting files'];
    let used = 0;
    for (const [path, content] of entries) {
      const block = `\n### ${path}\n\`\`\`\n${content}\n\`\`\`\n`;
      if (used + block.length > AcpChatInputComponent.SUPPORTING_FILES_CHAR_BUDGET) {
        parts.push(`\n_(supporting files truncated: ${path} omitted)_`);
        break;
      }
      parts.push(block);
      used += block.length;
    }
    return parts.join('');
  }

  onInput(): void {
    // The user is editing the text: stop re-applying an externally injected slash command.
    if (this.acpService.pendingSlashCommand()) {
      this.acpService.pendingSlashCommand.set(null);
    }
    // Editing a recalled prompt ends history browsing: whatever is in the box
    // now becomes the draft restored by ↓ past the newest prompt.
    this.historyIndex = null;
    this.draftBeforeHistory = '';
    const textarea = this.messageInput?.nativeElement;
    if (textarea) {
      // Only reset selectedIndex when the value actually changed (not on arrow key navigation)
      if (textarea.value !== this.inputValue()) {
        this.selectedIndex.set(0);
      }
      this.resizeTextarea(textarea);
    }
  }

  private resizeTextarea(textarea: HTMLTextAreaElement): void {
    textarea.style.height = 'auto';
    const maxHeight = 160;
    const newHeight = Math.min(textarea.scrollHeight, maxHeight);
    textarea.style.height = newHeight + 'px';
    textarea.style.overflowY = textarea.scrollHeight > maxHeight ? 'auto' : 'hidden';
  }

  // ============================================================================
  // Prompt history (↑ / ↓ recall)
  // ============================================================================

  /** Index into the prompt history while browsing; `null` means "editing the draft". */
  private historyIndex: number | null = null;
  /** Text that was in the textarea when history browsing started. */
  private draftBeforeHistory = '';
  /** Session the browsing state belongs to; a switch invalidates the index. */
  private historySessionId: string | null = null;

  /** User prompts already sent in the current transcript, oldest → newest. */
  private getPromptHistory(): string[] {
    return this.acpService.messages()
      .filter(msg => msg.role === 'user' && !!msg.content && msg.content.trim().length > 0)
      .map(msg => msg.content);
  }

  /**
   * ↑/↓ recall in the composer.
   *
   * `↑` fills the last user prompt, each further `↑` walks one prompt further
   * back (n presses = n-th prompt from the end). `↓` walks forward again and,
   * past the newest prompt, restores the draft that was in the box before
   * browsing started.
   *
   * Boundaries:
   * - Oldest prompt reached → no newer recall exists, so the key is not
   *   consumed and the caret behaves natively (pressing ↑ does not re-paint the
   *   same prompt).
   * - Newest prompt reached → the next ↓ leaves history mode and restores the
   *   draft (which may be empty), i.e. "zero prompts from the end".
   * - Empty transcript / session switch → history mode is dropped so a stale
   *   index can never point at a prompt from another session.
   *
   * Keys are only consumed when they actually navigate; otherwise the caret
   * keeps its native behaviour (e.g. moving through a multi-line draft).
   */
  private navigateHistory(event: KeyboardEvent): boolean {
    if (event.isComposing || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;

    const textarea = this.messageInput?.nativeElement as HTMLTextAreaElement | undefined;
    if (!textarea || textarea.disabled) return false;

    const history = this.getPromptHistory();
    if (history.length === 0) {
      this.resetHistoryNavigation();
      return false;
    }
    // A session switch can shrink (or replace) the transcript under an active index.
    if (this.historyIndex !== null && this.historyIndex > history.length - 1) {
      this.resetHistoryNavigation();
    }

    const current = this.historyIndex;
    let nextIndex: number;

    if (event.key === 'ArrowUp') {
      if (current === null) {
        // Enter history only from the first line, so ↑ still moves the caret
        // inside a multi-line draft. A single-line box enters from anywhere.
        if (textarea.selectionStart !== textarea.selectionEnd) return false;
        const firstLine = textarea.value.lastIndexOf('\n', textarea.selectionStart - 1) === -1;
        if (!firstLine) return false;
        this.draftBeforeHistory = textarea.value;
        nextIndex = history.length - 1;
      } else {
        // Already at the oldest prompt: leave native caret movement alone.
        if (current <= 0) return false;
        nextIndex = current - 1;
      }
    } else if (event.key === 'ArrowDown' && current !== null) {
      if (current >= history.length - 1) {
        // Past the newest prompt → back to the draft the user was typing.
        const draft = this.draftBeforeHistory;
        this.resetHistoryNavigation();
        event.preventDefault();
        this.applyHistoryValue(draft);
        return true;
      }
      nextIndex = current + 1;
    } else {
      return false;
    }

    this.historyIndex = nextIndex;
    event.preventDefault();
    this.applyHistoryValue(history[nextIndex]);
    return true;
  }

  /** Paints a recalled prompt into the composer with the caret at the end. */
  private applyHistoryValue(value: string): void {
    this.inputValue.set(value);
    this.selectedIndex.set(0);
    this.focusInputAtEnd(value);
  }

  private resetHistoryNavigation(): void {
    this.historyIndex = null;
    this.draftBeforeHistory = '';
  }

  onKeydown(event: KeyboardEvent): void {
    const commands = this.filteredCommands();
    const slashMenuVisible = this.inputValue().startsWith('/') && commands.length > 0;
    const agentMenuVisible = this.showAgentDropdown();
    const modeMenuVisible = this.showModeDropdown();
    const modelMenuVisible = this.showModelDropdown();
    const projectMenuVisible = this.showProjectDropdown();
    const mcpMenuVisible = this.showMcpDropdown();

    if (slashMenuVisible) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        const next = (this.selectedIndex() + 1) % commands.length;
        this.selectedIndex.set(next);
        this.scrollToActive(next, '.slash-command-menu', '.slash-command-item');
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        const prev = (this.selectedIndex() - 1 + commands.length) % commands.length;
        this.selectedIndex.set(prev);
        this.scrollToActive(prev, '.slash-command-menu', '.slash-command-item');
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        this.selectCommand(commands[this.selectedIndex()]);
        return;
      }
      // Tab completes the highlighted command instead of moving focus to the
      // next focusable element while the slash menu is open.
      if (event.key === 'Tab' && !event.shiftKey) {
        event.preventDefault();
        this.selectCommand(commands[this.selectedIndex()]);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        this.inputValue.set('');
        // The input was cleared without firing `input`: treat it as an edit so
        // an injected slash command is not re-applied later.
        this.acpService.pendingSlashCommand.set(null);
        return;
      }
    }

    if (agentMenuVisible) {
      const agentCount = this.acpService.installedAgents().length;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        const next = (this.agentSelectedIndex() + 1) % agentCount;
        this.agentSelectedIndex.set(next);
        this.scrollToActive(next, '.agent-dropdown', '.agent-option');
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        const prev = (this.agentSelectedIndex() - 1 + agentCount) % agentCount;
        this.agentSelectedIndex.set(prev);
        this.scrollToActive(prev, '.agent-dropdown', '.agent-option');
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        this.selectAgent(this.acpService.installedAgents()[this.agentSelectedIndex()]);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        this.showAgentDropdown.set(false);
        return;
      }
    }

    if (modeMenuVisible) {
      const modeOptions = this.modeConfig()?.options ?? [];
      const modeCount = modeOptions.length;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        const next = (this.modeSelectedIndex() + 1) % modeCount;
        this.modeSelectedIndex.set(next);
        this.scrollToActive(next, '.mode-dropdown', '.mode-option');
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        const prev = (this.modeSelectedIndex() - 1 + modeCount) % modeCount;
        this.modeSelectedIndex.set(prev);
        this.scrollToActive(prev, '.mode-dropdown', '.mode-option');
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        const option = modeOptions[this.modeSelectedIndex()];
        if (option) {
          this.selectMode(event, option.value);
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        this.showModeDropdown.set(false);
        return;
      }
    }

    if (modelMenuVisible) {
      const modelOptions = this.modelConfig()?.options ?? [];
      const modelCount = modelOptions.length;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        const next = (this.modelSelectedIndex() + 1) % modelCount;
        this.modelSelectedIndex.set(next);
        this.scrollToActive(next, '.model-dropdown', '.model-option');
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        const prev = (this.modelSelectedIndex() - 1 + modelCount) % modelCount;
        this.modelSelectedIndex.set(prev);
        this.scrollToActive(prev, '.model-dropdown', '.model-option');
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        const option = modelOptions[this.modelSelectedIndex()];
        if (option) {
          this.selectModel(event, option.value);
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        this.showModelDropdown.set(false);
        return;
      }
    }

    if (projectMenuVisible) {
      const projects = this.acpService.projects();
      const projectCount = projects.length;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        const next = (this.projectSelectedIndex() + 1) % projectCount;
        this.projectSelectedIndex.set(next);
        this.scrollToActive(next, '.project-dropdown', '.project-option');
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        const prev = (this.projectSelectedIndex() - 1 + projectCount) % projectCount;
        this.projectSelectedIndex.set(prev);
        this.scrollToActive(prev, '.project-dropdown', '.project-option');
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        const project = projects[this.projectSelectedIndex()];
        if (project) {
          this.selectProject(project);
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        this.showProjectDropdown.set(false);
        return;
      }
    }

    if (mcpMenuVisible) {
      const servers = this.mcpServers();
      if (event.key === 'Escape') {
        event.preventDefault();
        this.showMcpDropdown.set(false);
        return;
      }
    }

    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && this.navigateHistory(event)) {
      return;
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      this.sendMessage();
    }
  }

  selectCommand(cmd: { name: string; description: string }): void {
    // Picking a command from the menu counts as an edit: drop any externally
    // injected slash command so it cannot overwrite this choice later.
    this.acpService.pendingSlashCommand.set(null);
    this.fillSlashCommand(cmd.name);
  }

  /**
   * Prefills the textarea with a ready-made prompt (welcome-screen quick
   * action) and focuses the caret at the end so the user can edit before
   * sending. Clears any pending externally injected slash command.
   */
  prefillPrompt(text: string): void {
    this.acpService.pendingSlashCommand.set(null);
    this.resetHistoryNavigation();
    this.inputValue.set(text);
    this.selectedIndex.set(0);
    this.focusInputAtEnd(text);
  }

  /** Swaps the prompt's style description for a seed from the suggestion chips. */
  applyThemeSeed(seed: ThemePromptSeed): void {
    const value = `/${THEME_SKILL_NAME} ${buildThemePrompt(seed)}`;
    this.acpService.pendingSlashCommand.set(null);
    this.resetHistoryNavigation();
    this.inputValue.set(value);
    this.selectedIndex.set(0);
    this.focusInputAtEnd(value);
  }

  toggleChipsLibrary(): void {
    this.showChipsLibrary.update(open => !open);
  }

  selectChipCategory(id: string): void {
    this.activeChipCategoryId.set(id);
  }

  /**
   * Applies a library chip and closes the panel ("apply & close").
   * The chip's category is forced into the prompt as an explicit
   * `Chip category:` line so the skill can echo it back in the data model
   * (that is how the saved theme is filed into the theme library group).
   */
  applyLibraryChip(chip: ThemeChip): void {
    const categoryId = findChipCategoryIdByLabel(chip.label);
    const categoryLabel = this.chipCategories.find(c => c.id === categoryId)?.label ?? 'Other';
    const value = `/${THEME_SKILL_NAME} ${buildThemePrompt(chip)}\nChip category: ${categoryLabel} (id: ${categoryId})`;
    this.acpService.pendingSlashCommand.set(null);
    this.resetHistoryNavigation();
    this.inputValue.set(value);
    this.selectedIndex.set(0);
    this.focusInputAtEnd(value);
    this.showChipsLibrary.set(false);
  }

  /** Exits the theme-generation scenario by clearing the input. */
  clearThemeScenario(): void {
    this.acpService.pendingSlashCommand.set(null);
    this.showChipsLibrary.set(false);
    this.resetHistoryNavigation();
    this.inputValue.set('');
    const el = this.messageInput?.nativeElement as HTMLTextAreaElement | undefined;
    el?.focus();
  }

  private fillSlashCommand(name: string): void {
    const value = name.startsWith('/') ? `${name} ` : `/${name} `;
    this.resetHistoryNavigation();
    this.inputValue.set(value);
    this.selectedIndex.set(0);
    this.focusInputAtEnd(value);
  }

  /**
   * Focus the textarea with the caret at the end of `expected`, retrying while
   * the view settles: the subtree may still be inert, the textarea disabled,
   * ngModel may not have painted the value yet, or focus() may be refused for
   * any other transient reason. Retries stop as soon as this instance is
   * detached — the replacement instance applies the pending command itself.
   */
  private focusInputAtEnd(expected: string, retriesLeft = 50): void {
    if (retriesLeft <= 0) return;
    const el = this.messageInput?.nativeElement as HTMLTextAreaElement | undefined;
    if (el && !el.isConnected) return;
    if (el && !el.disabled && el.value === expected) {
      el.focus();
      if (document.activeElement === el) {
        el.setSelectionRange(expected.length, expected.length);
        this.resizeTextarea(el);
        return;
      }
      // focus() was refused (e.g. the subtree is still inert) → keep trying.
    }
    setTimeout(() => this.focusInputAtEnd(expected, retriesLeft - 1), 25);
  }


  private scrollToActive(index: number, menuSelector: string, itemSelector: string): void {
    const box = this.messageInput?.nativeElement?.closest('.acp-chat-input-box');
    const menu = box?.querySelector(menuSelector);
    if (!menu) return;
    const items = menu.querySelectorAll(itemSelector);
    items[index]?.scrollIntoView({ block: 'nearest' });
  }
}
