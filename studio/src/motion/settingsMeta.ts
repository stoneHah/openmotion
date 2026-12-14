import type { SettingsSection } from './workspacePageRouting';

export type SettingsSectionMeta = {
  id: SettingsSection;
  label: string;
  icon: string;
  group: string;
};

export const settingsCenterSections: readonly SettingsSectionMeta[] = [
  { id: 'account', label: 'Account', icon: 'user-3-line', group: 'Personal' },
  { id: 'subscription', label: 'Subscription & usage', icon: 'bank-card-line', group: 'Personal' },
  { id: 'usage', label: 'Credit usage', icon: 'bar-chart-line', group: 'Personal' },
  { id: 'providers', label: 'Model providers', icon: 'brain-line', group: 'Models & connections' },
  { id: 'models', label: 'Default Agent & models', icon: 'box-3-line', group: 'Models & connections' },
  { id: 'local', label: 'Local Agents', icon: 'computer-line', group: 'Models & connections' },
  { id: 'memory', label: 'Memory', icon: 'bookmark-line', group: 'Models & connections' },
  { id: 'mcp', label: 'MCP · Connect Agent', icon: 'plug-line', group: 'Models & connections' },
  { id: 'general', label: 'General', icon: 'equalizer-line', group: 'Preferences' },
  { id: 'appearance', label: 'Appearance', icon: 'palette-line', group: 'Preferences' },
  { id: 'privacy', label: 'Privacy & data', icon: 'shield-check-line', group: 'Preferences' },
  { id: 'help', label: 'Help', icon: 'question-line', group: 'Resources' },
  { id: 'about', label: 'About OpenMotion', icon: 'information-line', group: 'Resources' },
];

export function visibleSettingsCenterSections(
  localAgentsEnabled: boolean,
  modelProvidersEnabled = true,
): SettingsSectionMeta[] {
  return settingsCenterSections
    .filter(item => (localAgentsEnabled || item.id !== 'local') && (modelProvidersEnabled || item.id !== 'providers'))
    .map(item => (!localAgentsEnabled && item.id === 'models' ? { ...item, label: 'Default models' } : item));
}

export function settingsSectionLabel(
  section: SettingsSection,
  localAgentsEnabled = true,
  modelProvidersEnabled = true,
): string {
  return visibleSettingsCenterSections(localAgentsEnabled, modelProvidersEnabled).find(item => item.id === section)?.label
    ?? settingsCenterSections.find(item => item.id === section)?.label
    ?? 'Settings';
}
