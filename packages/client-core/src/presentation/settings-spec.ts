import type {MessageId} from '../../../i18n/src/index.ts';
import settingsSpecData from './settings-spec-data.js';

/** Approved Settings structure. Runtime facts and mutations come from checked bindings. */
export const settingsDesignRevision = '3b8aa4a12f223a5706ac38f046e7748ab54972af';
export type SettingsPlatform = 'web' | 'phone' | 'tv' | 'desktop';
export type SettingsOperatingSystem = 'android' | 'ios' | 'ipados' | 'tvos' | 'androidtv' | 'firetv' | 'roku' | 'webos' | 'tizen' | 'windows' | 'macos' | 'linux' | 'browser';
export type SettingsValue = string | number | boolean | null | readonly SettingsValue[] | Readonly<{[key: string]: SettingsValue}>;
export type SettingsAction = Readonly<{label: MessageId; style?: 'glass' | 'primary' | 'danger'; confirm?: MessageId; remove?: boolean; panel?: string}>;
export type SettingsOption = Readonly<{value: string | number | boolean; label: MessageId; hint?: MessageId; sets?: Readonly<Record<string, SettingsValue>>; locked?: boolean}>;
export type SettingsControl = Readonly<{
 type: 'toggle' | 'select' | 'segmented' | 'matrix' | 'number' | 'text' | 'folder' | 'action' | 'status' | 'link' | 'list' | 'readonly' | 'preview' | 'table';
 default?: SettingsValue; options?: readonly SettingsOption[]; dynamicOptions?: boolean; label?: MessageId; placeholder?: MessageId;
 style?: string; unit?: MessageId; min?: number; max?: number; step?: number; optional?: boolean; secret?: boolean;
 columns?: readonly Readonly<{id?: string; value?: string; label: MessageId; hint?: MessageId; kind?: string; sort?: boolean; width?: string}>[];
 items?: readonly Readonly<{id?: string; code?: string; label: MessageId; default?: string}>[];
 reorder?: boolean; drag?: boolean; addLabel?: MessageId; empty?: MessageId; itemAction?: SettingsAction; itemActions?: readonly SettingsAction[];
 addPanel?: string; addMenu?: readonly Readonly<{label: MessageId; icon: string; do: string}>[];
 panel?: string; confirm?: MessageId; second?: SettingsAction; to?: string; mono?: boolean; kind?: string; text?: MessageId; uses?: Readonly<Record<string, string>>;
 search?: MessageId; noun?: readonly MessageId[]; filters?: readonly Readonly<{id: string; label: MessageId; options: readonly Readonly<{value: string; label: MessageId}>[]; dynamicOptions?: boolean}>[];
 sort?: Readonly<{by: string; dir: 'asc' | 'desc'}>; select?: Readonly<{bulk: readonly SettingsAction[]}>; rowAction?: SettingsAction; rowActions?: readonly SettingsAction[]; height?: number;
}>;
export type SettingsRow = Readonly<{id: string; label: MessageId; help?: MessageId; control: SettingsControl; children?: readonly SettingsRow[];
 scope?: 'server' | 'account' | 'profile' | 'device'; key?: string; platforms?: readonly SettingsPlatform[]; os?: readonly SettingsOperatingSystem[]; shapes?: readonly string[]; audience?: string;
 enableWhen?: Readonly<{id: string; in?: readonly SettingsValue[]; notIn?: readonly SettingsValue[]; hide?: boolean}>; noChanged?: boolean}>;
export type SettingsGroup = Readonly<{title?: MessageId; description?: MessageId; platforms?: readonly SettingsPlatform[]; rows: readonly SettingsRow[]}>;
export type SettingsHolder = Readonly<{groups?: readonly SettingsGroup[]; advanced?: Readonly<{groups?: readonly SettingsGroup[]}>}>;
export type SettingsPanel = SettingsHolder & Readonly<{title?: MessageId; newTitle?: MessageId; searchName?: MessageId; tabs?: readonly (SettingsHolder & Readonly<{id: string; title: MessageId}>)[]; footer?: Readonly<{primary: MessageId; secondary?: MessageId}>}>;
/** A page's own tab: which of the section's groups and Advanced groups it holds, by index.
 * Every group is in exactly one tab. A client that does not draw tabs reads `groups` as before and loses nothing. */
export type SettingsSectionTab = Readonly<{id: string; title: MessageId; groups: readonly number[]; advanced?: readonly number[]}>;
export type SettingsSection = SettingsHolder & Readonly<{scope: 'account' | 'server'; id: string; title: MessageId; navGroup: string; icon: string; kind: string; platforms?: readonly SettingsPlatform[]; panels?: Readonly<Record<string, SettingsPanel>>; configOnly: readonly Readonly<{key: string; label: MessageId}>[];
 /** The page's tabs, when it has them. */
 tabs?: readonly SettingsSectionTab[]}>;

let cachedSettingsSpec: readonly SettingsSection[] | undefined;
/** Deferred accessor so Metro inlineRequires keeps the 644 KB settings-spec payload off cold boot. */
export function getSettingsSpec(): readonly SettingsSection[] {
  return cachedSettingsSpec ??= settingsSpecData as readonly SettingsSection[];
}

export const settingsSpec: readonly SettingsSection[] = new Proxy([] as unknown as readonly SettingsSection[], {
  get(_target, prop) {
    const data = getSettingsSpec();
    const value = Reflect.get(data, prop, data);
    return typeof value === 'function' ? value.bind(data) : value;
  },
  has(_target, prop) {
    return Reflect.has(getSettingsSpec(), prop);
  },
});

/** Held descriptor shape for the authored People Sign-in reset action (auth19/21).
 * It is deliberately not inserted into settingsSpec yet: the current People action
 * renderer maps an unrecognised action row to bulk disable/enable. Placement is the
 * first row of the person Account tab's Sign-in group, before Turn off account. */
export const personMemberResetCodeRow: SettingsRow = Object.freeze({
  id: 'people.resetCode', scope: 'account', key: 'account.reset_code',
  label: 'next.settings.people.resetCode',
  control: Object.freeze({type: 'action', style: 'glass', label: 'next.settings.people.resetCode'}),
});

export type SettingsRowLocation = Readonly<{section: SettingsSection; row: SettingsRow; group: SettingsGroup; advanced: boolean; ancestors: readonly SettingsRow[]; panelId?: string; tabId?: string}>;
/** One index for rendering, links and search; panel rows never leak into page groups. */
export function indexSettingsSpec(sections: readonly SettingsSection[] = getSettingsSpec()): ReadonlyMap<string, SettingsRowLocation> {
 const result = new Map<string, SettingsRowLocation>();
 for (const section of sections) {
  const visit = (holder: SettingsHolder, panelId?: string, tabId?: string, advanced = false) => {
   const rows = (items: readonly SettingsRow[], group: SettingsGroup, isAdvanced: boolean, ancestors: readonly SettingsRow[] = []) => {
    for (const row of items) {
     if (result.has(row.id)) throw new Error(`Duplicate Settings row: ${row.id}`);
     result.set(row.id, {section, row, group, advanced: isAdvanced, ancestors, ...(panelId ? {panelId} : {}), ...(tabId ? {tabId} : {})});
     rows(row.children ?? [], group, isAdvanced, [...ancestors, row]);
    }
   };
   for (const group of holder.groups ?? []) rows(group.rows, group, advanced);
   for (const group of holder.advanced?.groups ?? []) rows(group.rows, group, true);
  };
  visit(section);
  for (const [panelId, panel] of Object.entries(section.panels ?? {})) {
   visit(panel, panelId);
   for (const tab of panel.tabs ?? []) visit(tab, panelId, tab.id, tab.id === 'advanced');
  }
 }
 return result;
}
let cachedRowIndex: ReadonlyMap<string, SettingsRowLocation> | undefined;
/** Lazy row-index accessor; builds the index on first Settings access rather than at boot. */
export function getSettingsRowIndex(): ReadonlyMap<string, SettingsRowLocation> {
  return cachedRowIndex ??= indexSettingsSpec(getSettingsSpec());
}
export const settingsRowIndex: ReadonlyMap<string, SettingsRowLocation> = new Proxy(new Map<string, SettingsRowLocation>(), {
  get(_target, prop) {
    const index = getSettingsRowIndex();
    const value = Reflect.get(index, prop, index);
    return typeof value === 'function' ? value.bind(index) : value;
  },
  has(_target, prop) {
    return Reflect.has(getSettingsRowIndex(), prop);
  },
});

/** The tab of a section that holds a row (a search hit, a link to a row), or undefined when the page has no tabs. */
export function settingsSectionTab(section: SettingsSection, rowId: string): SettingsSectionTab | undefined {
  const has = (groups: readonly SettingsGroup[] | undefined, index: number) => {
    const rows = (all: readonly SettingsRow[]): boolean => all.some(row => row.id === rowId || rows(row.children ?? []));
    return rows(groups?.[index]?.rows ?? []);
  };
  return section.tabs?.find(tab => tab.groups.some(index => has(section.groups, index)) || (tab.advanced ?? []).some(index => has(section.advanced?.groups, index)));
}
