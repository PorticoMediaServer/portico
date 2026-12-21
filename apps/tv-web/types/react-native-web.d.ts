// react-native-web publishes no type declarations. The shared screens are type-checked against
// React Native's own types by the apps that own them (apps/native, apps/vega); this core declares
// only the views it extends, with their properties passed through as React Native's.
declare module 'react-native-web' {
  import type {ComponentType, ReactNode} from 'react';

  type Handler = ((event: never) => void) | null | undefined;
  // React Native's whole property set passes through untyped; the core reads only those below.
  export type ViewProps = {
    [property: string]: any;
    children?: ReactNode;
    focusable?: boolean;
    testID?: string;
  };
  export type PressableProps = ViewProps & {
    disabled?: boolean | null;
    onPress?: Handler;
    onPressIn?: Handler;
    onPressOut?: Handler;
    onLongPress?: Handler;
  };
  export type TextInputProps = ViewProps & {autoFocus?: boolean};

  export const View: ComponentType<ViewProps & {ref?: unknown}>;
  export const Pressable: ComponentType<PressableProps & {ref?: unknown}>;
  export const TextInput: ComponentType<TextInputProps & {ref?: unknown}>;
}
