import React, {useEffect, useRef} from 'react';
import {Platform, StyleSheet, Text, TextInput, View} from 'react-native';
import {defaultI18n} from '../../../../../packages/i18n/src';
import {useTheme} from '../theme';

export type PhonePINEntryProps = Readonly<{
  value: string; onChange: (value: string) => void; onComplete?: (value: string) => void;
  busy?: boolean; error?: boolean; label?: string; autoFocus?: boolean; testID?: string;
  /** False when the screen draws its own number pad: a hardware keyboard and code autofill still reach the field, the on-screen keyboard stays down
   * (`inputMode` 'none': React Native's TextInput ignores showSoftInputOnFocus whenever an inputMode is given). */
  softKeyboard?: boolean;
  /** Six boxes in two threes for a two-step code, its digits shown; four dots for a PIN. */
  length?: 4 | 6;
}>;

/** An iPad draws a floating bar of shortcuts at the bottom of the screen while any field has focus and no keyboard is up. It
 * covers the bottom row of a pad the screen draws itself. */
const floatingShortcutBar = Platform.OS === 'ios' && !Platform.isTV && (Platform as {isPad?: boolean}).isPad === true;

/** Four boxes over one real numeric input: the platform number pad and
 * password-manager one-time-code fill reach it, and the last digit submits once. */
export function PhonePINEntry({value, onChange, onComplete, busy = false, error = false, label = defaultI18n.t('pin.fourDigit'), autoFocus = true, testID, softKeyboard = true, length = 4}: PhonePINEntryProps) {
  const theme = useTheme(), input = useRef<TextInput>(null), submitted = useRef<string | undefined>(undefined);
  // Fewer than four digits forgets what was last sent, so a failed PIN can be sent again after one digit is retyped.
  useEffect(() => {if (value.length < length) submitted.current = undefined;}, [value, length]);
  const change = (next: string) => {
    const digits = next.replace(/[^0-9]/g, '').slice(0, length);
    if (digits.length < length) submitted.current = undefined;
    typed.current = digits; onChange(digits);
    if (digits.length === length && submitted.current !== digits) {submitted.current = digits; onComplete?.(digits);}
  };
  // On an iPad the screen's own pad starts without the field focused, so no bar covers it. A tap on the boxes focuses the field for
  // a hardware keyboard, with its shortcuts and suggestions off; the next digit from the pad lets the field go again.
  const padOnly = !softKeyboard && floatingShortcutBar, typed = useRef(value);
  useEffect(() => {
    if (padOnly && value !== typed.current) input.current?.blur();
    typed.current = value;
  }, [padOnly, value]);
  const shown = Math.min(value.length, length - 1), code = length === 6;
  return <View testID={testID} style={{alignSelf: 'stretch', height: 68, justifyContent: 'center'}}>
    <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{flexDirection: 'row', justifyContent: 'center', gap: code ? 8 : 14}}>
      {Array.from({length}, (_, index) => <View key={index} testID={`${testID ?? 'phone-pin'}-box-${index}`}
        style={{flex: code ? 1 : undefined, width: code ? undefined : 58, maxWidth: 58, height: 68, borderRadius: 15, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center', marginLeft: code && index === 3 ? 8 : 0,
          backgroundColor: `${theme.colors.ink}9E`, borderColor: error ? theme.colors.danger : index === shown && !busy ? theme.colors.accentStrong : theme.colors.lineStrong}}>
        {index < value.length && (code ? <Text style={[theme.type.pageTitle, {color: theme.colors.text}]}>{value[index]}</Text>
          : <View style={{width: 11, height: 11, borderRadius: 5.5, backgroundColor: theme.colors.text}}/>)}
      </View>)}
    </View>
    <TextInput ref={input} testID={testID ? `${testID}-input` : undefined} accessibilityLabel={label} value={value} onChangeText={change} editable={!busy}
      keyboardType="number-pad" inputMode={softKeyboard ? 'numeric' : 'none'} autoComplete={padOnly ? 'off' : 'one-time-code'} textContentType={padOnly ? 'none' : 'oneTimeCode'}
      {...(padOnly ? {disableKeyboardShortcuts: true, autoCorrect: false, spellCheck: false} : {})}
      maxLength={length} secureTextEntry={!code} caretHidden autoFocus={autoFocus && !padOnly} showSoftInputOnFocus={softKeyboard}
      style={[StyleSheet.absoluteFill, {opacity: 0}]}/>
  </View>;
}
