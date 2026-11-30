export type WelcomeTabId = 'working' | 'coding' | 'design';

export type WelcomeTabIcon = 'check-circle' | 'code' | 'smile';

export type WelcomeActionIcon = 'file-text' | 'dollar' | 'pie-chart' | 'home' | 'bug' | 'test' | 'refresh' | 'git' | 'layout' | 'grid' | 'palette' | 'type' | 'generate-theme';

export interface WelcomeAction {
  id: string;
  labelKey: string;
  icon: WelcomeActionIcon;
  /** Translation key for the static prompt template prefilled into the chat input. */
  promptKey?: string;
  /**
   * Dynamic entry (mirrors Settings → "+ Generate themes using AI"): prefills
   * the Theme-generator skill with a randomly seeded style prompt instead of
   * a localized prompt resolved through `promptKey`.
   */
  themeGenerator?: boolean;
}

export interface WelcomeTab {
  id: WelcomeTabId;
  labelKey: string;
  icon: WelcomeTabIcon;
  actions: readonly WelcomeAction[];
}

/**
 * Welcome-screen presets: each category tab swaps the quick-action tags
 * below it; clicking a tag prefills the chat input (editable before
 * sending) with its localized `promptKey`, except the `themeGenerator` entry which
 * loads the Theme-generator skill with a random seed (same behavior as
 * Settings → "+ Generate themes using AI"). Static prompts open with an
 * instruction to ask clarifying questions so the agent does not guess
 * missing details.
 */
export const WELCOME_TABS: readonly WelcomeTab[] = [
  {
    id: 'working',
    labelKey: 'acp.welcome.tabs.working',
    icon: 'check-circle',
    actions: [
      {
        id: 'documentation',
        labelKey: 'acp.welcome.actions.documentation.label',
        icon: 'file-text',
        promptKey: 'acp.welcome.actions.documentation.prompt',
      },
      {
        id: 'financial-services',
        labelKey: 'acp.welcome.actions.financialServices.label',
        icon: 'dollar',
        promptKey: 'acp.welcome.actions.financialServices.prompt',
      },
      {
        id: 'visualization',
        labelKey: 'acp.welcome.actions.visualization.label',
        icon: 'pie-chart',
        promptKey: 'acp.welcome.actions.visualization.prompt',
      },
      {
        id: 'personal-workspace',
        labelKey: 'acp.welcome.actions.personalWorkspace.label',
        icon: 'home',
        promptKey: 'acp.welcome.actions.personalWorkspace.prompt',
      },
    ],
  },
  {
    id: 'coding',
    labelKey: 'acp.welcome.tabs.coding',
    icon: 'code',
    actions: [
      {
        id: 'fix-bug',
        labelKey: 'acp.welcome.actions.fixBug.label',
        icon: 'bug',
        promptKey: 'acp.welcome.actions.fixBug.prompt',
      },
      {
        id: 'write-tests',
        labelKey: 'acp.welcome.actions.writeTests.label',
        icon: 'test',
        promptKey: 'acp.welcome.actions.writeTests.prompt',
      },
      {
        id: 'refactor',
        labelKey: 'acp.welcome.actions.refactor.label',
        icon: 'refresh',
        promptKey: 'acp.welcome.actions.refactor.prompt',
      },
      {
        id: 'review-changes',
        labelKey: 'acp.welcome.actions.reviewChanges.label',
        icon: 'git',
        promptKey: 'acp.welcome.actions.reviewChanges.prompt',
      },
    ],
  },
  {
    id: 'design',
    labelKey: 'acp.welcome.tabs.design',
    icon: 'smile',
    actions: [
      {
        id: 'generate-theme',
        labelKey: 'acp.welcome.actions.generateTheme.label',
        icon: 'generate-theme',
        themeGenerator: true,
      },
      {
        id: 'landing-page',
        labelKey: 'acp.welcome.actions.landingPage.label',
        icon: 'layout',
        promptKey: 'acp.welcome.actions.landingPage.prompt',
      },
      {
        id: 'dashboard',
        labelKey: 'acp.welcome.actions.dashboard.label',
        icon: 'grid',
        promptKey: 'acp.welcome.actions.dashboard.prompt',
      },
      {
        id: 'color-system',
        labelKey: 'acp.welcome.actions.colorSystem.label',
        icon: 'palette',
        promptKey: 'acp.welcome.actions.colorSystem.prompt',
      },
      {
        id: 'typography',
        labelKey: 'acp.welcome.actions.typography.label',
        icon: 'type',
        promptKey: 'acp.welcome.actions.typography.prompt',
      },
    ],
  },
];
