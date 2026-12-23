import type {ReactNode} from 'react';
import {defaultI18n} from '@i18n';
import {AuthActions, AuthStage} from '../../kit/accounts';
import {Button} from '../../kit/controls';
import type {PorticoCodeChallenge} from '../../platform/portico-code-sign-in';

/** The code the person approves in their browser to sign this app in with a Portico Account. Before
 * the code has come it says so; Cancel is there from the start. */
export function PorticoCodeStage({children, challenge, onCancel}: {children: ReactNode; challenge?: PorticoCodeChallenge; onCancel: () => void}) {
  return <AuthStage phoneShape="top">
    {children}
    {challenge ? <>
      <p>{defaultI18n.t('auth.verificationCode')}</p>
      <h2 role="status" data-portico-code>{challenge.code}</h2>
      <p>{challenge.verifyUrl}</p>
    </> : <p role="status">{defaultI18n.t('status.loading')}</p>}
    <AuthActions><Button variant="ghost" onClick={onCancel}>{defaultI18n.t('action.cancel')}</Button></AuthActions>
  </AuthStage>;
}
