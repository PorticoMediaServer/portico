/**
 * The shared motion policy's effects tier, set before any shared module reads it
 * (`apps/native/src-next/platform/motion-policy.ts`). Television browsers run the lite tier from the
 * first frame: focus glides and row movement stay (they are how the viewer follows the remote),
 * while blur, parallax and layered effects that a television's GPU cannot keep at frame rate are
 * left out. This module must be the entry's first import.
 */
(globalThis as {__PORTICO_EFFECTS_TIER__?: string}).__PORTICO_EFFECTS_TIER__ = 'lite';
export {};
