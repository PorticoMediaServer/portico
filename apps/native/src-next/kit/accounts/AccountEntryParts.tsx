import React, {Children, Fragment, isValidElement, type ReactNode} from 'react';
import {Image, Text, View} from 'react-native';
import QRCode from 'react-native-qrcode-svg';
import {feedbackSpec, rowSpec, tvAccountSpec} from '@portico/design';
import {Button, Focusable} from '../controls';
import {colorAlpha} from '../controls/control-model';
import {Icon} from '../Icon';
import {TVAccountFields} from '../frames/TVAuthLayout';
import {textLines, useTheme} from '../theme';
import {LegalAgreement} from './LegalAgreement';

/** A sign-in step's fields: inside the TV account fields on a TV, one stacked column above the actions elsewhere. */
export function AccountEntryFields({children}: {children: ReactNode}) {
  const theme = useTheme();
  return theme.isTV ? <TVAccountFields>{children}</TVAccountFields> : <View style={{alignSelf: 'stretch', gap: 14, marginBottom: 20}}>{children}</View>;
}

/** The small line over first-run setup's title on a phone ("Set up this server"). */
export function AccountEntryStep({children}: {children: string}) {
  const theme = useTheme();
  return <Text style={[theme.type.accountStep, {color: theme.colors.textSecondary}]}>{children}</Text>;
}

/** The Terms of Use and Privacy line at the foot of the first sign-in page. */
export function AccountEntryLegal({onOpenLink}: {onOpenLink: (url: string) => void}) {
  const theme = useTheme();
  return <LegalAgreement style={[theme.type.accountLegal, {color: theme.colors.textTertiary, textAlign: 'center', marginTop: 'auto', paddingTop: 24}]}
    linkStyle={{color: theme.colors.accentStrong}} onOpenLink={onOpenLink}/>;
}

/** "Your Portico Account ended": said on the first sign-in page, above its choices. */
export function AccountEntryEndedNotice({children}: {children: string}) {
  const theme = useTheme();
  return <Text accessibilityRole="alert" style={[theme.type.caption, {color: theme.colors.text, marginBottom: 16}]}>{children}</Text>;
}

/** Why a sign-in page opened, said above its choices: nothing went wrong, so it is the notice box in its own tone, not an error. */
export function AccountEntryNotice({children}: {children: string}) {
  const theme = useTheme(), box = feedbackSpec.notice, tone = box.tones.info, colour = theme.colors[tone.color as 'accent'];
  return <View testID="accounts-entry-notice" accessibilityRole="alert" accessibilityLiveRegion="polite"
    style={{flexDirection: 'row', alignItems: 'center', alignSelf: 'stretch', gap: box.gap[theme.column], padding: box.padding[theme.column],
      borderRadius: box.radius[theme.column], borderWidth: 1, backgroundColor: colorAlpha(colour, tone.tintAlpha), borderColor: colorAlpha(colour, tone.borderAlpha),
      marginBottom: theme.spec.field.error.blockGap[theme.column]}}>
    <Icon name="i-info" size={theme.isTV ? 28 : 20} color={theme.colors.accentStrong}/>
    <Text style={[theme.type[box.text], {color: theme.colors.text, flexShrink: 1, minWidth: 0}]}>{children}</Text>
  </View>;
}

/** Show or hide the password typed into the field it sits in. */
export function AccountEntryPasswordToggle({shown, label, disabled, onPress}: {shown: boolean; label: string; disabled: boolean; onPress: () => void}) {
  return <Button testID="accounts-password-visibility" variant="text" size="compact" iconOnly icon={shown ? 'i-eyeoff' : 'i-eye'} iconSize={18}
    accessibilityLabel={label} accessibilityState={{selected: shown}} disabled={disabled} style={{height: 40, width: 40, paddingHorizontal: 0}} onPress={onPress}/>;
}

/** Signing this device in with a code another device approves: the QR code, the code, the address to type it at, and a note
 * (it refreshes by itself, or why it stopped). */
export function AccountEntryCode({qr, code, address, note}: {qr?: string; code: string; address?: string; note: string}) {
  const theme = useTheme();
  // Centred under the screen's centred title and intro: the QR, the code, the address and the note read as one block.
  return <View style={{gap: 16, marginBottom: 20, alignItems: 'center'}}>{qr && <QRCode value={qr} size={theme.isTV ? 240 : 180}/>}
    <Text selectable style={[theme.type.title, {color: theme.colors.text, textAlign: 'center'}]}>{code}</Text>
    {address && <Text selectable style={[theme.type.body, {color: theme.colors.textSecondary, textAlign: 'center'}]}>{address}</Text>}
    <Text style={[theme.type.caption, {color: theme.colors.textTertiary, textAlign: 'center'}]}>{note}</Text>
  </View>;
}

/** The Portico Account step's other ways in, stacked under its own action (providers, Create, Forgot, a local server). */
export function AccountEntryChoices({children}: {children: ReactNode}) {
  return <View style={{alignSelf: 'stretch', gap: 10, marginTop: 10}}>{children}</View>;
}

/** The Terms and Privacy line at the foot of the Portico Account step, links underlined in accent. */
export function AccountEntryChoicesLegal({onOpenLink}: {onOpenLink: (url: string) => void}) {
  const theme = useTheme();
  return <LegalAgreement style={[theme.type.caption, {color: theme.colors.textSecondary, textAlign: 'center', marginTop: 6}]}
    linkStyle={{color: theme.colors.accent, textDecorationLine: 'underline'}} onOpenLink={onOpenLink}/>;
}

/** A quiet sentence a sign-in step adds under its form (privacy, how codes work). */
export function AccountEntryNote({children, selectable = false}: {children: string; /** An address the person may copy. */ selectable?: boolean}) {
  const theme = useTheme();
  return <Text selectable={selectable || undefined} style={[theme.type.caption, {color: theme.colors.textSecondary}]}>{children}</Text>;
}

/** Quiet sentences stacked close under a form. */
export function AccountEntryNotes({children}: {children: ReactNode}) {
  return <View style={{alignSelf: 'stretch', gap: 4, marginTop: 4}}>{children}</View>;
}

/** "Check your email" after a reset link: how long the link lasts, then the privacy sentence, above the action. */
export function AccountEntrySentNotes({expiry, privacy}: {expiry: string; privacy: string}) {
  const theme = useTheme();
  return <>
    <Text style={[theme.type.caption, {color: theme.colors.textSecondary, marginBottom: 8}]}>{expiry}</Text>
    <Text style={[theme.type.caption, {color: theme.colors.textSecondary, marginBottom: 16}]}>{privacy}</Text>
  </>;
}

/** A quiet sentence under a step's actions. */
export function AccountEntryFootNote({children}: {children: string}) {
  const theme = useTheme();
  return <Text style={[theme.type.caption, {color: theme.colors.textSecondary, marginTop: 10}]}>{children}</Text>;
}

/** Under a code step: Send the code again, centred, and how codes work. */
export function AccountEntryResend({action, help}: {action: ReactNode; help: string}) {
  const theme = useTheme();
  return <View style={{alignSelf: 'stretch', gap: 10, marginTop: 14}}>
    <View style={{alignSelf: 'center'}}>{action}</View>
    <Text style={[theme.type.caption, {color: theme.colors.textTertiary, textAlign: 'center'}]}>{help}</Text>
  </View>;
}

/** A step's facts and fields above its actions, stacked (`roomy` for a form with text fields: 14 instead of 12). */
export function AccountEntryDetails({children, roomy = false}: {children: ReactNode; roomy?: boolean}) {
  return <View style={{alignSelf: 'stretch', gap: roomy ? 14 : 12, marginBottom: 18}}>{children}</View>;
}

/** One line of a step's facts: `strong` (a name or heading), `primary` (body in the text colour), `secondary` (body, quieter)
 * or `caption` (small and quieter). */
export function AccountEntryLine({children, tone = 'secondary'}: {children: string; tone?: 'strong' | 'primary' | 'secondary' | 'caption'}) {
  const theme = useTheme();
  const type = tone === 'strong' ? theme.type.bodyStrong : tone === 'caption' ? theme.type.caption : theme.type.body;
  return <Text style={[type, {color: tone === 'strong' || tone === 'primary' ? theme.colors.text : theme.colors.textSecondary}]}>{children}</Text>;
}

/** The Portico wordmark over a joining step's title. */
export function AccountEntryWordmark({label}: {label: string}) {
  return <Image source={require('../../../assets/wordmark.png')} accessibilityLabel={label} resizeMode="contain" style={{width: 74, height: 17}}/>;
}

/** The server's address over the identity check's title. */
export function AccountEntryAddress({children}: {children: string}) {
  const theme = useTheme();
  return <View><Text style={[theme.type.bodyStrong, {color: theme.colors.text}]}>{children}</Text></View>;
}

/** Scan a QR code instead: its hint, then the button. */
export function AccountEntryScan({hint, children}: {hint: string; children: ReactNode}) {
  const theme = useTheme();
  return <View style={{gap: 6}}><Text style={[theme.type.caption, {color: theme.colors.textSecondary}]}>{hint}</Text>{children}</View>;
}

/** A step's quieter actions stacked under its own (`tight` for a list of links: 8). */
export function AccountEntryActions({children, tight = false}: {children: ReactNode; tight?: boolean}) {
  return <View style={{alignSelf: tight ? 'stretch' : undefined, gap: tight ? 8 : 12}}>{children}</View>;
}

/** The small heading over a group of quieter ways in ("Signed in here before?"). */
export function AccountEntryGroupLabel({children}: {children: string}) {
  const theme = useTheme();
  return <Text accessibilityRole="header" style={[theme.type.captionStrong, {color: theme.colors.textTertiary, textAlign: 'center', marginTop: 8}]}>{children}</Text>;
}

/** A TV code screen's quiet line when the other device declined or the code failed. */
export function AccountEntryCodeNote({children}: {children: string}) {
  const theme = useTheme();
  return <Text style={[theme.type.caption, {color: theme.colors.textTertiary, marginBottom: 28}]}>{children}</Text>;
}

/** The Portico Account's servers, one row each, above the step's actions: one group on a phone or tablet, separate rows on a TV. */
export function AccountEntryServerList({children}: {children: ReactNode}) {
  const theme = useTheme();
  if (theme.isTV) return <View style={{alignSelf: 'stretch', width: tvAccountSpec.fieldsWidth, gap: tvAccountSpec.wide.list.gap, marginBottom: tvAccountSpec.beforeActionsGap}}>{children}</View>;
  return <View style={{alignSelf: 'stretch', borderRadius: 14, overflow: 'hidden', borderWidth: 1, borderColor: theme.colors.lineStrong, backgroundColor: theme.colors.raised}}>
    {Children.toArray(children).map((row, index) => <Fragment key={isValidElement(row) ? row.key : index}>
      {index > 0 && <View style={{height: 1, backgroundColor: theme.colors.lineSoft}}/>}
      {row}
    </Fragment>)}
  </View>;
}

/** One server on the Portico Account: leading server icon tile, title + subtitle stack, subtle Owner pill, and trailing chevron. */
export function AccountEntryServerRow({name, owner, subtitle, offline, online = false, disabled, preferredFocus, accessibilityLabel, onPress}: {
  name: string; owner?: string; subtitle?: string; offline: boolean; /** Known to be reachable; neither this nor `offline` when nobody has said. */ online?: boolean; disabled: boolean; preferredFocus: boolean; accessibilityLabel: string; onPress: () => void;
}) {
  const theme = useTheme();
  if (theme.isTV) {
    const tile = tvAccountSpec.rowIcon;
    const accent = theme.colors.accentStrong ?? '#5cb3e2';
    return <Focusable accessibilityRole="button" focusKind="row" focusRadius={rowSpec.group.radius.tv}
      disabled={disabled} preferredFocus={preferredFocus} accessibilityLabel={accessibilityLabel} onPress={onPress}
      style={{flexDirection: 'row', alignItems: 'center', gap: rowSpec.leadingGap.tv,
        minHeight: rowSpec.minHeight.withSubtitle.tv, paddingHorizontal: rowSpec.paddingX.tv, paddingVertical: rowSpec.paddingY.tv,
        borderRadius: rowSpec.group.radius.tv, backgroundColor: theme.colors.raised,
        borderWidth: 1, borderColor: theme.colors.lineSoft, opacity: offline ? .55 : 1}}>
      <View style={{width: tile.box, height: tile.box, borderRadius: tile.radius, alignItems: 'center', justifyContent: 'center',
        backgroundColor: theme.colors.raisedBright}}>
        <Icon name="i-server" size={tile.glyph} color={offline ? theme.colors.textTertiary : theme.colors.accentStrong}/>
      </View>
      <View style={{flex: 1, minWidth: 0, gap: 6}}>
        <Text {...textLines(1)} style={[theme.type.bodyStrong, {color: theme.colors.text}]}>{name}</Text>
        {subtitle && <Text {...textLines(1)} style={[theme.type.caption, {color: theme.colors.textTertiary}]}>{subtitle}</Text>}
      </View>
      {owner && <View style={{paddingHorizontal: 14, paddingVertical: 5, borderRadius: 999,
        backgroundColor: `${accent}1F`, borderWidth: 1, borderColor: `${accent}38`}}>
        <Text style={[theme.type.captionStrong, {color: theme.colors.accentStrong}]}>{owner}</Text>
      </View>}
      <Icon name="i-right" size={26} color={theme.colors.textTertiary}/>
    </Focusable>;
  }
  const accent = theme.colors.accent ?? '#2f86bb';
  return <Focusable accessibilityRole="button" focusTreatment="none" focusRadius={14}
    disabled={disabled} preferredFocus={preferredFocus} accessibilityLabel={accessibilityLabel} onPress={onPress}
    style={({focused, pressed}) => ({flexDirection: 'row', alignItems: 'center', gap: 12,
      minHeight: 64, paddingHorizontal: 14, paddingVertical: 12,
      backgroundColor: pressed || focused ? theme.colors.raisedHigh : 'transparent'})}>
    <View style={{width: 38, height: 38, borderRadius: 10, alignItems: 'center', justifyContent: 'center',
      backgroundColor: offline ? theme.colors.raisedBright : `${accent}1F`}}>
      <Icon name="i-server" size={19} color={offline ? theme.colors.textTertiary : theme.colors.accentStrong}/>
    </View>
    <View style={{flex: 1, minWidth: 0, gap: 3}}>
      <Text {...textLines(1)} style={[theme.type.bodyStrong, {color: offline ? theme.colors.textSecondary : theme.colors.text}]}>{name}</Text>
      {subtitle && <View style={{flexDirection: 'row', alignItems: 'center', gap: 6}}>
        {(online || offline) && <View style={{width: 7, height: 7, borderRadius: 4, backgroundColor: online ? theme.colors.healthy : theme.colors.textTertiary}}/>}
        <Text {...textLines(1)} style={[theme.type.caption, {flexShrink: 1, color: theme.colors.textSecondary}]}>{subtitle}</Text>
      </View>}
    </View>
    {owner && <View style={{paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999,
      backgroundColor: `${accent}1F`}}>
      <Text style={[theme.type.captionStrong, {color: theme.colors.accentStrong}]}>{owner}</Text>
    </View>}
    <Icon name="i-right" size={16} color={theme.colors.textTertiary}/>
  </Focusable>;
}
