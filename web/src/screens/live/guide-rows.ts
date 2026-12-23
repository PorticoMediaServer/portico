import type {GuideChannelRow, GuideProgram, RowPrograms} from '@core/guide/index.ts';
import type {GuideRowData} from './GuideScreen';
import type {RowWitness} from './row-witness';

const sameProgrammes = (a: readonly GuideProgram[], b: readonly GuideProgram[]) => a.length === b.length
  && a.every((programme, index) => programme === b[index] || programme.id === b[index]!.id && JSON.stringify(programme) === JSON.stringify(b[index]));

/**
 * The guide's drawn rows, each the same object as last time while it says the same thing: a clock tick, a scroll or a
 * selection then draws only the rows it changes. One owner per guide opening; rows no longer asked for are dropped.
 */
export function createGuideRows(read: (index: number, start: number, end: number) => RowPrograms & Readonly<{channel?: GuideChannelRow}>, witness: (index: number, channel: GuideChannelRow) => RowWitness) {
  let held = new Map<number, GuideRowData>();
  return (first: number, last: number, start: number, end: number): readonly GuideRowData[] => {
    const next = new Map<number, GuideRowData>();
    for (let index = first; index <= last; index++) {
      const {channel, programs, complete, failed} = read(index, start, end), before = held.get(index);
      next.set(index, before && before.channel === channel && before.complete === complete && before.failed === failed && sameProgrammes(before.programs, programs) ? before
        : {index, ...(channel ? {channel, witness: before?.channel === channel && before.witness ? before.witness : witness(index, channel)} : {}), programs, complete, failed});
    }
    held = next;
    return [...next.values()];
  };
}
