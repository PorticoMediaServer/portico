let listener;
export const addEventListener = fn => {
  listener = fn;
  return () => { if (listener === fn) listener = undefined; };
};
export const emitNetwork = state => listener?.(state);
