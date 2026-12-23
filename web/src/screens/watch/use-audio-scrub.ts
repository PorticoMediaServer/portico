import {useEffect, useRef, useState, type ChangeEvent, type InputHTMLAttributes, type PointerEvent} from 'react';

/** The pause after the last keyboard step before the player moves. */
const KEY_SETTLE_MS = 250;

/**
 * The audio players' timeline. Dragging moves the line and its times only; the player seeks once, to where the pointer
 * is let go. Steps from the keyboard gather the same way, so holding an arrow is one seek, not one for every step.
 * `playing` names what is playing: a drag still under way when it changes is dropped, never applied to the next track.
 */
export function useAudioScrub(playing: string, position: number, seek: (seconds: number) => void): Readonly<{
  position: number; input: Pick<InputHTMLAttributes<HTMLInputElement>, 'onPointerDown' | 'onPointerUp' | 'onPointerCancel' | 'onChange'>;
}> {
  const [held, setHeld] = useState<Readonly<{playing: string; seconds: number}>>();
  const pointer = useRef<number | undefined>(undefined), timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const commit = useRef(seek); commit.current = seek;
  const stop = () => {if (timer.current !== undefined) {clearTimeout(timer.current); timer.current = undefined;}};
  useEffect(() => () => {stop(); pointer.current = undefined; setHeld(undefined);}, [playing]);
  const shown = held && held.playing === playing ? held.seconds : undefined;
  return {
    position: shown ?? position,
    input: {
      onPointerDown: (event: PointerEvent<HTMLInputElement>) => {
        if (event.currentTarget.disabled || pointer.current !== undefined) return;
        stop(); pointer.current = event.pointerId; setHeld({playing, seconds: position});
        event.currentTarget.setPointerCapture?.(event.pointerId);
      },
      onPointerUp: (event: PointerEvent<HTMLInputElement>) => {
        if (pointer.current !== event.pointerId) return;
        const seconds = event.currentTarget.valueAsNumber;
        pointer.current = undefined; setHeld(undefined);
        if (shown !== undefined && Number.isFinite(seconds)) commit.current(seconds);
      },
      onPointerCancel: () => {pointer.current = undefined; setHeld(undefined);},
      onChange: (event: ChangeEvent<HTMLInputElement>) => {
        const seconds = event.currentTarget.valueAsNumber;
        if (!Number.isFinite(seconds)) return;
        setHeld({playing, seconds});
        if (pointer.current !== undefined) return;
        stop(); timer.current = setTimeout(() => {timer.current = undefined; setHeld(undefined); commit.current(seconds);}, KEY_SETTLE_MS);
      },
    },
  };
}
