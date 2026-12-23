import React from 'react';
import {defaultI18n} from '../../../../../../packages/i18n/src';
import {AccountEntryNearby, AccountEntryNearbyLine, AccountEntryNearbyServer} from '../../../kit/accounts/AccountEntryParts';
import {AimedActions, useAimedButton} from '../../../kit/accounts/AimedActions';
import {Button, TextField} from '../../../kit/controls';
import {FocusProvider, FocusRegion, useFocusRegistry, useRefusedMove} from '../../../kit/focus';
import {TVAccountFields, TVAuthLayout} from '../../../kit/frames/TVAuthLayout';
import {useDestinationEntryFocus} from '../../../screens/destinations/useEntryFocus';
import {useTVBusyEntryRevision} from '../../../tv/auth/entry-revision';

const t = defaultI18n.t, region = 'accounts.address';

export type TVFindServerProps = Readonly<{
  address: string; onAddressChange: (value: string) => void; busy: boolean; error?: React.ReactNode;
  found: readonly Readonly<{origin: string; name: string; host: string; setupRequired: boolean}>[];
  searching: boolean; failed: boolean;
  onContinue: () => void; onChoose: (origin: string) => void; onSearchAgain: () => void; onBack: () => void;
}>;

/** Use a local server on a TV: its address, or one found on this network. The keyboard's own Done or Go continues. */
export function TVFindServerPage(props: TVFindServerProps) {
  return <FocusProvider><FindServer {...props}/></FocusProvider>;
}

function FindServer({address, onAddressChange, busy, error, found, searching, failed, onContinue, onChoose, onSearchAgain, onBack}: TVFindServerProps) {
  const registry = useFocusRegistry(), revision = useTVBusyEntryRevision(busy), ready = !busy && !!address.trim();
  // The page starts on the address, and returns to it when a server refused or could not be reached.
  useDestinationEntryFocus({visible: !busy, intent: 'enter', revision}, {regionId: region, childId: 'address'});
  const go = useAimedButton(ready);
  useRefusedMove('down', ready ? {regionId: region, childId: 'address'} : undefined, () => registry.focus({regionId: region, childId: 'inspect'}));
  const submit = () => {if (ready) onContinue(); else registry.focus({regionId: region, childId: 'address'});};
  return <TVAuthLayout testID="accounts-entry" title={t('accounts.signIn.local')}>
    <FocusRegion id={region} entry="address" enabled={!busy}
      order={['address', 'inspect', 'back', ...found.map(value => `server:${value.origin}`), 'search-again']}>
      <TVAccountFields>
        <TextField focusId="address" testID="accounts-entry-address" label={t('accounts.signIn.address')} value={address} onChangeText={onAddressChange} editable={!busy}
          autoCapitalize="none" autoCorrect={false} keyboardType="url" returnKeyType="go" submitBehavior="blurAndSubmit"
          nextFocusDown={go.nextFocusDown} onSubmitEditing={submit}/>
      </TVAccountFields>
      {error}
      <AimedActions aim={go.aim}>
        <Button ref={go.ref} focusId="inspect" testID="accounts-entry-inspect" disabled={!ready} loading={busy ? true : undefined} onPress={onContinue}>{t('action.continue')}</Button>
        <Button focusId="back" testID="accounts-entry-back" variant="glass" disabled={busy} onPress={onBack}>{t('action.back')}</Button>
      </AimedActions>
      <AccountEntryNearby>
        <AccountEntryNearbyLine>{t('playOn.onThisNetwork')}</AccountEntryNearbyLine>
        {searching && <AccountEntryNearbyLine>{t('status.loading')}</AccountEntryNearbyLine>}
        {failed && <AccountEntryNearbyLine kind="notice" alert>{t('connection.discovery.failed')}</AccountEntryNearbyLine>}
        {!searching && !failed && found.length === 0 && <AccountEntryNearbyLine kind="notice">{t('connection.discovery.empty')}</AccountEntryNearbyLine>}
        {found.map(value => <AccountEntryNearbyServer key={value.origin} host={value.host}>
          <Button focusId={`server:${value.origin}`} variant="glass" disabled={busy} onPress={() => onChoose(value.origin)}>
            {value.name}{value.setupRequired ? ' · ' + t('accounts.setup.confirmAction') : ''}
          </Button>
        </AccountEntryNearbyServer>)}
        {!searching && <Button focusId="search-again" variant="link" disabled={busy} onPress={onSearchAgain}>{t('web.chooser.tryAgain')}</Button>}
      </AccountEntryNearby>
    </FocusRegion>
  </TVAuthLayout>;
}
