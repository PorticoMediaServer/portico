import type * as Vega from '@amazon-devices/react-native-kepler';

type AnimatedLike = typeof Vega.Animated;

function forceJsDriver<T extends Record<string, unknown>>(config: T): T {
  return config && typeof config === 'object' ? {...config, useNativeDriver: false} : config;
}

/**
 * Vega Kepler runs Fabric/Bridgeless where legacy Paper `NativeAnimatedModule` calls
 * `synchronouslyUpdateViewOnUIThread(tag, props)` and logs `FATAL: No component view manager for tag`
 * on every frame whenever `Animated.{timing,spring,decay}` uses `useNativeDriver: true`.
 * Coercing `useNativeDriver: false` keeps `Animated` on the safe JS driver while Reanimated handles
 * UI-thread worklets.
 */
export function createKeplerAnimated<T extends AnimatedLike>(sdkAnimated: T): T {
  const timing = (value: Parameters<AnimatedLike['timing']>[0], config: Parameters<AnimatedLike['timing']>[1]) =>
    sdkAnimated.timing(value, forceJsDriver(config as unknown as Record<string, unknown>) as never);
  const spring = (value: Parameters<AnimatedLike['spring']>[0], config: Parameters<AnimatedLike['spring']>[1]) =>
    sdkAnimated.spring(value, forceJsDriver(config as unknown as Record<string, unknown>) as never);
  const decay = (value: Parameters<AnimatedLike['decay']>[0], config: Parameters<AnimatedLike['decay']>[1]) =>
    sdkAnimated.decay(value, forceJsDriver(config as unknown as Record<string, unknown>) as never);
  const event = (argMapping: Parameters<AnimatedLike['event']>[0], config?: Parameters<AnimatedLike['event']>[1]) =>
    sdkAnimated.event(
      argMapping,
      config ? (forceJsDriver(config as unknown as Record<string, unknown>) as never) : config,
    );

  return new Proxy(sdkAnimated as unknown as Record<string | symbol, unknown>, {
    get(target, name) {
      if (name === 'timing') return timing;
      if (name === 'spring') return spring;
      if (name === 'decay') return decay;
      if (name === 'event') return event;
      return target[name];
    },
  }) as unknown as T;
}
