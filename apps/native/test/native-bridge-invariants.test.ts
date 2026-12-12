/** Static invariants for native Apple (ObjC/Swift/tvOS entitlements) and Android (Kotlin) bridges. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync, readFileSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const nativeRoot = fileURLToPath(new URL('..', import.meta.url));
const read = (rel: string): string => readFileSync(join(nativeRoot, rel), 'utf8');

function walk(dir: string, exts: readonly string[]): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const info = statSync(full);
    if (info.isDirectory()) out.push(...walk(full, exts));
    else if (exts.some(ext => entry.endsWith(ext))) out.push(full);
  }
  return out.sort();
}

function plistArrayValues(plist: string, key: string): string[] {
  const match = plist.match(new RegExp(`<key>${key}</key>\\s*<array>([\\s\\S]*?)</array>`));
  if (!match) return [];
  return [...match[1].matchAll(/<string>([^<]+)<\/string>/g)].map(m => m[1]);
}

test('A7 P0-1: tvOS app and TopShelf extension share the prefixed keychain access group without Release defaults fallback', () => {
  const appEntitlements = read('tvos/Portico/Keychain.entitlements');
  const shelfEntitlements = read('tvos/TopShelf/TopShelf.entitlements');
  const sharedGroup = '$(AppIdentifierPrefix)group.tv.getportico.app';

  const appGroups = plistArrayValues(appEntitlements, 'keychain-access-groups');
  const shelfGroups = plistArrayValues(shelfEntitlements, 'keychain-access-groups');

  assert.equal(
    appGroups[0],
    '$(AppIdentifierPrefix)$(PRODUCT_BUNDLE_IDENTIFIER)',
    'Portico app must keep its bundle-private keychain access group first',
  );
  assert.ok(appGroups.includes(sharedGroup), 'Portico Keychain.entitlements must declare shared TopShelf keychain group');
  assert.ok(shelfGroups.includes(sharedGroup), 'TopShelf.entitlements must declare shared TopShelf keychain group');
  assert.ok(plistArrayValues(appEntitlements, 'com.apple.security.application-groups').includes('group.tv.getportico.app'));
  assert.ok(plistArrayValues(shelfEntitlements, 'com.apple.security.application-groups').includes('group.tv.getportico.app'));

  const objc = read('Native/PorticoTopShelf.m');
  assert.doesNotMatch(objc, /kSecAttrAccessGroup\s*:\s*PorticoTopShelfGroup\b/, 'PorticoTopShelf.m must not pass unprefixed group to kSecAttrAccessGroup');
  assert.match(objc, /PorticoTopShelfAccessGroup\(/, 'PorticoTopShelf.m must resolve prefixed keychain access group');
  // Every plaintext defaults token write in PorticoTopShelf.m must be fenced inside #if DEBUG.
  const writeMatch = objc.match(/\[defaults setObject:token forKey:@"topshelf\.token"\]/);
  assert.ok(writeMatch && writeMatch.index !== undefined);
  const beforeWrite = objc.slice(0, writeMatch.index);
  assert.ok(
    beforeWrite.lastIndexOf('#if DEBUG') > beforeWrite.lastIndexOf('#endif'),
    'Plaintext topshelf.token defaults write must only exist in Debug builds',
  );

  const swift = read('tvos/TopShelf/ContentProvider.swift');
  assert.doesNotMatch(swift, /kSecAttrAccessGroup as String:\s*group\b/, 'ContentProvider.swift must not pass unprefixed group to kSecAttrAccessGroup');
  assert.match(swift, /keychainAccessGroup\(\)/, 'ContentProvider.swift must resolve prefixed keychain access group');
  const readFallback = swift.match(/UserDefaults\(suiteName:\s*group\)\?\.string\(forKey:\s*"topshelf\.token"\)/);
  assert.ok(readFallback && readFallback.index !== undefined);
  const beforeRead = swift.slice(0, readFallback.index);
  assert.ok(
    beforeRead.lastIndexOf('#if DEBUG') > beforeRead.lastIndexOf('#endif'),
    'Plaintext topshelf.token defaults read fallback must only exist in Debug builds',
  );
});

test('A7 P0-3 & P2-4: every Apple NSURLSession/URLSession delegate handles server trust challenges and forgets refused certs', () => {
  const files = [
    ...walk(join(nativeRoot, 'Native'), ['.h', '.m', '.mm', '.swift']),
    join(nativeRoot, 'tvos/TopShelf/ContentProvider.swift'),
  ];
  const checkedDelegates: string[] = [];

  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    // Match ObjC delegate declarations and find their @implementation block in the same file.
    const objcInterfaces = [
      ...source.matchAll(/@interface\s+(\w+)(?:\s*\([^)]*\))?\s*(?::\s*\w+\s*)?<[^>]*NSURLSession(?:Data|Download|Task)?Delegate[^>]*>/g),
    ];
    for (const match of objcInterfaces) {
      const name = match[1];
      checkedDelegates.push(`${file.slice(nativeRoot.length + 1)}:${name}`);
      const implRegex = new RegExp(`@implementation\\s+${name}(?:\\s*\\([^)]*\\))?[\\s\\S]*?@end`, 'g');
      const impls = [...source.matchAll(implRegex)].map(m => m[0]);
      assert.ok(impls.length > 0, `Missing @implementation for URLSession delegate ${name}`);
      const combined = impls.join('\n');
      assert.match(
        combined,
        /URLSession:\(NSURLSession\s*\*\)[^\n]*didReceiveChallenge:/,
        `Delegate ${name} in ${file} must implement URLSession:didReceiveChallenge:completionHandler:`,
      );
      if (name !== 'PorticoTrustProofDelegate') {
        assert.match(
          combined,
          /\[PorticoServerTrust handleChallenge:/,
          `Delegate ${name} in ${file} must delegate TLS challenges to PorticoServerTrust`,
        );
      }
    }

    // Match Swift URLSession delegate classes.
    const swiftClasses = [
      ...source.matchAll(/class\s+(\w+)\s*:\s*[^{]*URLSession(?:Data|Download|Task)?Delegate[^{]*\{/g),
    ];
    for (const match of swiftClasses) {
      const name = match[1];
      checkedDelegates.push(`${file.slice(nativeRoot.length + 1)}:${name}`);
      const body = source.slice(match.index ?? 0);
      assert.match(
        body,
        /func\s+urlSession\([^\n]*didReceive\s+challenge:\s*URLAuthenticationChallenge/,
        `Swift URLSession delegate ${name} in ${file} must implement didReceive challenge`,
      );
    }
  }

  assert.ok(checkedDelegates.some(d => d.endsWith(':PorticoListeningRequest')), 'PorticoListeningRequest must be verified');
  assert.ok(checkedDelegates.some(d => d.endsWith(':ARIndexFetch')), 'ARIndexFetch must be verified');
  assert.ok(checkedDelegates.length >= 10, `Expected >= 10 URLSession delegates, saw ${checkedDelegates.length}`);

  const trust = read('Native/PorticoServerTrust.m');
  const forgetBlock = trust.match(/\+\s*\(void\)forget:\(NSString \*\)origin\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
  assert.match(forgetBlock, /\[PorticoTrustRefused removeObjectForKey:key\]/, 'forget: must clear PorticoTrustRefused');
  const forgetServerBlock = trust.match(/\+\s*\(BOOL\)forgetServerCertificates:[\s\S]*?\n\}/)?.[0] ?? '';
  assert.match(
    forgetServerBlock,
    /\[PorticoTrustRefused removeObjectForKey:/,
    'forgetServerCertificates: must clear PorticoTrustRefused',
  );
});

test('A7 P1-11: Apple PorticoQueueTransport checks completed under request lock before creating/resuming tasks', () => {
  const header = read('Native/PorticoQueueTransport.h');
  const launchBlock = header.match(/\+\s*\(void\)launchRequests:[^\n]*\{[\s\S]*?\n\}/)?.[0] ?? '';
  assert.ok(launchBlock.length > 0, 'PorticoQueueTransport must launch requests outside the class lock');
  assert.match(launchBlock, /@synchronized\(request\)\{[\s\S]*?if\(request\.completed\)continue;[\s\S]*?\[task resume\];/);
  const dequeueBlock = header.match(/\+\s*\(NSArray<PorticoQueueRequest \*> \*\)dequeueReady\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
  assert.ok(dequeueBlock.length > 0, 'PorticoQueueTransport must separate dequeueReady from task resume');
  assert.doesNotMatch(dequeueBlock, /\[task resume\]/, 'dequeueReady must never resume tasks while holding class lock');
});

test('A7 P1-12: Apple PorticoDownloads protects moved files & resume.data and avoids remove: double-dispatch race', () => {
  const downloads = read('Native/PorticoDownloads.m');
  assert.match(
    downloads,
    /NSURLFileProtectionCompleteUntilFirstUserAuthentication\s+forKey:NSURLFileProtectionKey/,
    'PorticoDownloads.m must apply CompleteUntilFirstUserAuthentication to moved download/extra files',
  );
  // Every resume.data write must include NSDataWritingFileProtectionCompleteUntilFirstUserAuthentication.
  const resumeWrites = [...downloads.matchAll(/writeToURL:(?:\[self resumeURLFor:[^\]]+\]|resumeURL)\s+options:([^\s]+(?:\s*\|\s*[^\s]+)*)/g)];
  assert.ok(resumeWrites.length >= 3, `Expected >= 3 resume.data writes, found ${resumeWrites.length}`);
  for (const [, options] of resumeWrites) {
    assert.match(
      options,
      /NSDataWritingFileProtectionCompleteUntilFirstUserAuthentication/,
      `resume.data write missing file protection: ${options}`,
    );
  }
  const removeBlock = downloads.match(/-\s*\(void\)remove:\(NSString \*\)identifier resolve:[\s\S]*?\n\}/)?.[0] ?? '';
  assert.ok(removeBlock.length > 0);
  assert.doesNotMatch(
    removeBlock,
    /\[self taskFor:identifier then:[\s\S]*dispatch_async\(self->_queue/,
    'remove: must not nest a second dispatch_async inside taskFor:',
  );
});

test('A7 P1-6: all Android JobScheduler JobInfo IDs across main sources are unique', () => {
  const androidMain = join(nativeRoot, 'android/app/src/main');
  const files = walk(androidMain, ['.kt', '.java']);
  const jobIdsFile = read('android/app/src/main/java/tv/getportico/portico/native/PorticoJobIds.kt');
  const registry = new Map<string, number>();
  for (const [, name, num] of jobIdsFile.matchAll(/const val (\w+)\s*=\s*(\d+)/g)) {
    registry.set(name, Number(num));
  }
  assert.ok(registry.size >= 2, 'PorticoJobIds must declare at least DOWNLOAD and HOME_SHELF');

  const used = new Map<number, string>();
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const localConsts = new Map<string, number>();
    for (const [, name, expr] of source.matchAll(/const val (\w+)\s*=\s*(PorticoJobIds\.(\w+)|(\d+))/g)) {
      const value = expr.startsWith('PorticoJobIds.') ? registry.get(expr.split('.')[1]) : Number(expr);
      if (value !== undefined) localConsts.set(name, value);
    }
    for (const match of source.matchAll(/JobInfo\.Builder\(\s*([A-Za-z0-9_.]+)\s*,/g)) {
      const token = match[1];
      const id = /^\d+$/.test(token)
        ? Number(token)
        : token.startsWith('PorticoJobIds.')
          ? registry.get(token.split('.')[1])
          : localConsts.get(token);
      assert.ok(id !== undefined && id > 0, `Could not resolve JobScheduler ID '${token}' in ${file}`);
      const rel = file.slice(nativeRoot.length + 1);
      assert.ok(!used.has(id), `Duplicate JobScheduler ID ${id} used in both ${used.get(id)} and ${rel}`);
      used.set(id, `${rel} (${token})`);
    }
  }
  assert.ok(used.size >= 2, `Expected >= 2 JobInfo.Builder sites, found ${used.size}`);
});
