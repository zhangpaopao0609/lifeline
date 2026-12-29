import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ALL_PERMISSION_IDS,
  COMMAND_EVENTS,
  commandPayloadSchema,
  emptyCursorState,
  exchangeBodySchema,
  HUB_PERMISSION_MODES,
  IDE_KINDS,
  IDE_LABELS,
  isHubPermissionModeId,
  isIdeKind,
  isPermissionCommandId,
  isPermissionModeId,
  parseIde,
  PERMISSION_INHERIT,
  PERMISSION_MODES,
  toAgentPlatform,
  wrapIncomingFull,
} from '@lifeline/protocol';

describe('protocol package', () => {
  it('COMMAND_EVENTS includes switch_window and send_message', () => {
    assert.ok(COMMAND_EVENTS.includes('command:send_message'));
    assert.ok(COMMAND_EVENTS.includes('command:switch_window'));
  });

  it('emptyCursorState has the fields the web and agent both read', () => {
    const s = emptyCursorState();
    assert.equal(s.connected, false);
    assert.equal(s.agentActivitySource, 'none');
    assert.equal(s.questionnaire, null);
  });

  it('IDE_KINDS / IDE_LABELS / parseIde / isIdeKind / wrapIncomingFull reflect the 6 active slots', () => {
    assert.deepEqual(IDE_KINDS, ['grok-build', 'cursor', 'codebuddy', 'codebuddy-insiders', 'vscode', 'antigravity']);
    assert.deepEqual(IDE_LABELS, {
      'grok-build': 'Grok Build',
      'cursor': 'Cursor',
      'codebuddy': 'CodeBuddy',
      'codebuddy-insiders': 'CodeBuddy Insiders',
      'vscode': 'VS Code',
      'antigravity': 'Antigravity Hub',
    });
    assert.equal(parseIde('codebuddy'), 'codebuddy');
    assert.equal(parseIde('cursor'), 'cursor');
    assert.equal(parseIde('nope'), 'grok-build');
    assert.equal(parseIde('retired-ide'), 'grok-build');
    assert.equal(isIdeKind('cursor'), true);
    assert.equal(isIdeKind('retired-ide'), false);
    assert.equal(isIdeKind('grok-build'), true);
    const wrapped = wrapIncomingFull({ agentStatus: 'idle', messages: [] });
    assert.deepEqual(wrapped, { ides: {} });
  });

  it('commandPayloadSchema requires commandId and restricts permissionId to canonical permission modes', () => {
    assert.equal(commandPayloadSchema.safeParse({}).success, false);
    assert.equal(commandPayloadSchema.safeParse({ commandId: 'c1', text: 'hi' }).success, true);
    assert.equal(commandPayloadSchema.safeParse({ commandId: 'c2', permissionId: 'default' }).success, true);
    assert.equal(commandPayloadSchema.safeParse({ commandId: 'c3', permissionId: 'full-access' }).success, true);
    assert.equal(commandPayloadSchema.safeParse({ commandId: 'c4', permissionId: 'request-review' }).success, true);
    assert.equal(commandPayloadSchema.safeParse({ commandId: 'c5', permissionId: 'auto' }).success, true);
    assert.equal(commandPayloadSchema.safeParse({ commandId: 'c6', permissionId: 'turbo' }).success, true);
    assert.equal(commandPayloadSchema.safeParse({ commandId: 'c7', permissionId: 'inherit' }).success, true);
    assert.equal(commandPayloadSchema.safeParse({ commandId: 'c8', permissionId: '' }).success, false);
    assert.equal(commandPayloadSchema.safeParse({ commandId: 'c9', permissionId: '   ' }).success, false);
    assert.equal(commandPayloadSchema.safeParse({ commandId: 'c10', permissionId: 'access' }).success, false);
    assert.equal(commandPayloadSchema.safeParse({ commandId: 'c11', permissionId: 'a'.repeat(128) }).success, false);
  });

  it('distinguishes CodeBuddy, Hub, and combined permission command ids', () => {
    assert.deepEqual(PERMISSION_MODES, ['default', 'full-access']);
    assert.deepEqual(HUB_PERMISSION_MODES, ['request-review', 'default', 'auto', 'turbo']);
    assert.equal(PERMISSION_INHERIT, 'inherit');
    assert.deepEqual(ALL_PERMISSION_IDS, ['default', 'full-access', 'request-review', 'auto', 'turbo', 'inherit']);

    assert.equal(isPermissionModeId('default'), true);
    assert.equal(isPermissionModeId('full-access'), true);
    assert.equal(isPermissionModeId('turbo'), false);
    assert.equal(isPermissionModeId('inherit'), false);

    assert.equal(isHubPermissionModeId('request-review'), true);
    assert.equal(isHubPermissionModeId('default'), true);
    assert.equal(isHubPermissionModeId('auto'), true);
    assert.equal(isHubPermissionModeId('turbo'), true);
    assert.equal(isHubPermissionModeId('full-access'), false);
    assert.equal(isHubPermissionModeId('inherit'), false);
    assert.equal(isHubPermissionModeId('bogus'), false);

    for (const id of ALL_PERMISSION_IDS)
      assert.equal(isPermissionCommandId(id), true);
    assert.equal(isPermissionCommandId(''), false);
    assert.equal(isPermissionCommandId('bogus'), false);
    assert.equal(isPermissionCommandId(null), false);
  });

  // Live upgrade/uninstall commands pick the platform the machine reported; unknown counts as "not reported" and the web UI falls back to the OS toggle
  it('toAgentPlatform keeps the three known platforms and drops the rest', () => {
    assert.equal(toAgentPlatform('win32'), 'win32');
    assert.equal(toAgentPlatform('darwin'), 'darwin');
    assert.equal(toAgentPlatform('linux'), 'linux');
    assert.equal(toAgentPlatform('freebsd'), undefined);
    assert.equal(toAgentPlatform(''), undefined);
    assert.equal(toAgentPlatform(undefined), undefined);
    assert.equal(toAgentPlatform(42), undefined);
  });

  it('exchangeBodySchema requires code and agentId', () => {
    assert.equal(exchangeBodySchema.safeParse({ code: 'abc' }).success, false);
    assert.equal(exchangeBodySchema.safeParse({ code: 'abc', agentId: 'machine-1' }).success, true);
    assert.equal(exchangeBodySchema.safeParse({}).success, false);
  });
});
