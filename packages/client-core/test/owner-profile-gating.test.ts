import assert from 'node:assert/strict';
import test from 'node:test';
import {effectiveServerRole, parseDirectSnapshot, type DirectSnapshot} from '../src/profile-management.ts';
import {settingsStructure} from '../src/presentation/settings-structure.ts';

function directSnapshot(accountRole: 'owner' | 'admin' | 'member', isPrimary: boolean): DirectSnapshot {
  const sessionRole = isPrimary ? accountRole : 'member';
  return parseDirectSnapshot({
    me: {
      account: {id: 'acc-1', username: 'qaweekend', role: accountRole},
      role: sessionRole,
      canManageAccount: isPrimary,
      rememberProfiles: true,
      pinRememberDays: -1,
    },
    profiles: {
      items: [
        {id: 'prof-main', name: 'Main', color: 'blue', isPrimary: true, pinRequired: false},
        {id: 'prof-kids', name: 'Kids', color: 'mint', isPrimary: false, pinRequired: false},
      ],
    },
  }, {serverId: 'srv-1'});
}

test('BUG-002: effectiveServerRole grants owner/admin only on the primary profile with active server-management authority', () => {
  const ownerPrimary = directSnapshot('owner', true);
  assert.equal(effectiveServerRole(ownerPrimary, {serverId: 'srv-1', accountId: 'acc-1', profileId: 'prof-main', role: 'owner'}), 'owner');

  // Owner account on Kids (non-primary) profile must resolve to member even though account.role is still 'owner'.
  const ownerKids = directSnapshot('owner', false);
  assert.equal(ownerKids.account.role, 'owner');
  assert.equal(ownerKids.canManage, false);
  assert.equal(ownerKids.capabilities.manageServer, false);
  assert.equal(effectiveServerRole(ownerKids, {serverId: 'srv-1', accountId: 'acc-1', profileId: 'prof-kids', role: 'member'}), 'member');
  assert.equal(effectiveServerRole(ownerKids), 'member');

  // Defense-in-depth: even if a snapshot mistakenly retained canManage/manageServer, a non-primary profileId or member session role denies owner access.
  assert.equal(effectiveServerRole(ownerPrimary, {serverId: 'srv-1', accountId: 'acc-1', profileId: 'prof-kids', role: 'owner'}), 'member');
  assert.equal(effectiveServerRole(ownerPrimary, {serverId: 'srv-1', accountId: 'acc-1', profileId: 'prof-main', role: 'member'}), 'member');
  assert.equal(effectiveServerRole({...ownerPrimary, account: {...ownerPrimary.account, disabled: true}}, {serverId: 'srv-1', accountId: 'acc-1', profileId: 'prof-main', role: 'owner'}), 'member');

  // Admin primary vs non-primary profile.
  const adminPrimary = directSnapshot('admin', true);
  const adminKids = directSnapshot('admin', false);
  assert.equal(effectiveServerRole(adminPrimary, {serverId: 'srv-1', accountId: 'acc-1', profileId: 'prof-main', role: 'admin'}), 'admin');
  assert.equal(effectiveServerRole(adminKids, {serverId: 'srv-1', accountId: 'acc-1', profileId: 'prof-kids', role: 'member'}), 'member');

  // Non-owner member account (even on its primary profile where canManage is true for account settings).
  const memberPrimary = directSnapshot('member', true);
  assert.equal(memberPrimary.canManage, true);
  assert.equal(memberPrimary.capabilities.manageServer, false);
  assert.equal(effectiveServerRole(memberPrimary, {serverId: 'srv-1', accountId: 'acc-1', profileId: 'prof-main', role: 'member'}), 'member');
});

test('BUG-002: settingsStructure shows Server Dashboard & Server Settings only for primary Owner/Admin profiles and hides them for Kids/non-primary and member profiles', () => {
  for (const platform of ['web', 'phone', 'tv'] as const) {
    // Owner + primary profile -> sees Server Dashboard & Server Settings.
    const ownerPrimary = settingsStructure({owner: true, isPrimary: true, platform, capabilities: {manageServer: true}});
    const serverHeading = ownerPrimary.headings.find(heading => heading.id === 'server');
    assert.ok(serverHeading, `${platform}: owner primary profile sees Server heading`);
    assert.ok(serverHeading.pages.some(page => page.id === 'dashboard'), `${platform}: owner primary profile sees Server Dashboard`);
    if (platform !== 'tv') {
      assert.ok(serverHeading.pages.some(page => page.id === 'general'), `${platform}: owner primary profile sees General`);
      assert.ok(serverHeading.pages.some(page => page.id === 'libraries'), `${platform}: owner primary profile sees Libraries`);
      assert.ok(serverHeading.pages.some(page => page.id === 'people'), `${platform}: owner primary profile sees People`);
    }

    // Owner + non-primary / Kids profile -> hides Server Dashboard and all Server Settings (even if owner: true were passed).
    for (const deniedContext of [
      {owner: false, isPrimary: false, platform, capabilities: {manageServer: false}},
      {owner: true, isPrimary: false, platform, capabilities: {manageServer: true}},
      {owner: true, isPrimary: true, platform, capabilities: {manageServer: false}},
      {owner: false, administrator: true, isPrimary: false, platform, capabilities: {manageServer: true}},
    ]) {
      const denied = settingsStructure(deniedContext);
      assert.equal(denied.headings.some(heading => heading.id === 'server'), false, `${platform}: non-primary/non-managing profile hides Server heading`);
    }

    // Non-owner member account -> hides Server Dashboard and all Server Settings.
    const member = settingsStructure({owner: false, administrator: false, isPrimary: true, platform, capabilities: {manageServer: false}});
    assert.equal(member.headings.some(heading => heading.id === 'server'), false, `${platform}: member hides Server heading`);
  }
});
