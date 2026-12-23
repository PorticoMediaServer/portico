import {rebaseDraft} from '@core/freshness-actions.ts';
import type {RepairData} from '@core/metadata-repair.ts';

/** Lock-only edits must retain a list's values, just as the visible Tags field does. */
export function metadataDraftValue(data: RepairData | null | undefined, field: string): string {
  const original = data?.snapshot.fields[field];
  return data?.schema.find(spec => spec.field === field)?.type === 'list'
    ? (original?.values ?? []).join(', ')
    : original?.value ?? '';
}

export type MetadataFieldDraft = Readonly<{value: string; locked: boolean; values?: readonly string[]}>;
/** Editing protects the new value; a deliberate lock toggle keeps the existing draft value. */
export function patchMetadataDraft(data: RepairData | null | undefined, field: string, current: MetadataFieldDraft | undefined, patch: Partial<MetadataFieldDraft>): MetadataFieldDraft {
  const list = data?.schema.find(spec => spec.field === field)?.type === 'list';
  const values = list ? patch.values ?? current?.values ?? data?.snapshot.fields[field]?.values ?? [] : undefined;
  return {value: values ? values.join(', ') : patch.value ?? current?.value ?? metadataDraftValue(data, field),
    ...(values ? {values: [...values]} : {}),
    locked: patch.locked ?? (patch.value !== undefined || patch.values !== undefined ? true : current?.locked ?? data?.snapshot.fields[field]?.locked ?? false)};
}

/** Edits carried onto a newer read of the same title, after a save that was refused or had no answer. What the person
 * changed keeps their value; a lock they only toggled takes the title's new value; a field the title no longer has is dropped. */
export function rebaseMetadataDraft(before: RepairData, after: RepairData, draft: Readonly<Record<string, MetadataFieldDraft>>): Readonly<Record<string, MetadataFieldDraft>> {
  const rebased: Record<string, MetadataFieldDraft> = {};
  for (const [field, edited] of Object.entries(draft)) {
    if (!after.schema.some(spec => spec.field === field)) continue;
    const {merged} = rebaseDraft(patchMetadataDraft(before, field, undefined, {}), edited, patchMetadataDraft(after, field, undefined, {}));
    rebased[field] = merged.values ? {...merged, value: merged.values.join(', ')} : merged;
  }
  return rebased;
}
