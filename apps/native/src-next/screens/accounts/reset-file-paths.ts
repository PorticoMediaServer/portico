import type {ResetFileLocation} from '../../../../../packages/client-core/src/account-reset';

/** A server never publishes its operating system or data folder before sign-in,
 * where anyone who can reach it could read them. So these are help for each system, never a substitute for
 * the server's path: the file is always reset-code.txt in its Keys folder. */
const systems = [
  {kind: 'linux', name: 'Linux', path: '/var/lib/portico/Keys/reset-code.txt', detail: {key: 'accounts.recovery.fileManual', path: '~/.local/share/portico/Keys/reset-code.txt'}},
  // Windows runs the server as the signed-in user, so there is no service account's folder.
  {kind: 'windows', name: 'Windows', path: '%LOCALAPPDATA%\\Portico\\Keys\\reset-code.txt'}, // lint-strings-allow file path, not copy
  {kind: 'macos', name: 'macOS', path: '~/Library/Application Support/Portico/Keys/reset-code.txt'},
  {kind: 'docker', name: 'Docker', path: '/config/Keys/reset-code.txt', detail: {key: 'accounts.recovery.fileDocker'}},
] as const;

export function ownerResetFilePaths(location?: Pick<ResetFileLocation, 'fileName'>) {
  return {fileName: location?.fileName ?? 'reset-code.txt', systems};
}
