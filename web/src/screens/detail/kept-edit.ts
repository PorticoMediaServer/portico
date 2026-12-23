import type {ContainerFlag, ContainerStateApi} from '@core/container-state.ts';
import {setItemState} from '@core/items.ts';
import type {ScreenContext} from './context';
import {t} from './text';

/**
 * A personal edit the server didn't answer is kept on this device and sent once the server is back: `sync_pending` is
 * that news, not a failure. The page stays as it is with the edit already on it; the shell counts what is waiting.
 */
export const editKept = (error: unknown): boolean => (error as {code?: unknown} | null | undefined)?.code === 'sync_pending';
export const sayEditKept = (context: ScreenContext): void => context.effects.notify?.(t('sync.kept'));

/** Sets a title's My List or Favorite flag and answers what it is now. It only writes: a read first would fail out of
 * reach of the server, and the edit would never be kept. */
export async function setTitleFlag(context: ScreenContext, api: ContainerStateApi, id: string, flag: ContainerFlag, value: boolean, signal?: AbortSignal): Promise<boolean> {
  try {
    const {state} = await setItemState(api, id, flag === 'favorite' ? {favorite: value} : {inList: value}, signal);
    return flag === 'favorite' ? state.favorite : state.inList;
  } catch (error) {
    if (!editKept(error)) throw error;
    sayEditKept(context);
    return value;
  }
}
