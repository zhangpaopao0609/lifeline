import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createLiveBodySync } from '../packages/web/src/lib/live-body-sync.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const readSource = (rel: string) => readFileSync(join(root, rel), 'utf8');

describe('createLiveBodySync', () => {
  it('fetches uncached body on same-machine live <-> read-only IDE switch and verifies cached body', () => {
    const sync = createLiveBodySync();

    // Initial landing on live grok-build (uncached) via state:full
    sync.onStateFullStart();
    assert.equal(sync.onLiveKeyChange('grok-build:g1', false, false), 'fetch');
    assert.equal(sync.onStateFullSettled('grok-build:g1', false, false), 'none');

    // Same-machine switch to uncached read-only codebuddy (no machine:select / no state:full)
    assert.equal(sync.onLiveKeyChange('codebuddy:c1', false, false), 'fetch');
    // Repeated store ticks on the same key do not re-trigger
    assert.equal(sync.onLiveKeyChange('codebuddy:c1', false, false), 'none');

    // Same-machine switch back to uncached idle grok-build still fetches
    assert.equal(sync.onLiveKeyChange('grok-build:g1', false, false), 'fetch');

    // Once codebuddy:c1 is cached, switching back verifies instead of full fetch
    assert.equal(sync.onLiveKeyChange('codebuddy:c1', true, false), 'verify');

    // Unavailable session never triggers fetch or verify
    assert.equal(sync.onLiveKeyChange('codebuddy:missing', false, true), 'none');
    // Empty key is a no-op
    assert.equal(sync.onLiveKeyChange('', false, false), 'none');
  });

  it('suppresses stale-machine fetches during cross-machine switch until state:full arrives without double-fetching', () => {
    const sync = createLiveBodySync();
    sync.onStateFullStart();
    assert.equal(sync.onLiveKeyChange('grok-build:mac-1', true, false), 'verify');
    assert.equal(sync.onStateFullSettled('grok-build:mac-1', true, false), 'none');

    // Cross-machine switch: selectMachine runs before setSelectedIde
    sync.onMachineChange('linux-box');
    assert.equal(sync.isAwaitingStateFull(), true);

    // Stale Mac codebuddy state seen right after setSelectedIde('codebuddy') must be suppressed
    assert.equal(sync.onLiveKeyChange('codebuddy:stale-mac', false, false), 'none');
    assert.equal(sync.onLiveKeyChange('codebuddy:stale-mac', true, false), 'none');

    // New machine's state:full arrives: lifts suppression before applyStateFull
    sync.onStateFullStart();
    assert.equal(sync.isAwaitingStateFull(), false);
    // Inside applyStateFull, subscribe sees the new machine's uncached session -> fetches once
    assert.equal(sync.onLiveKeyChange('codebuddy:linux-1', false, false), 'fetch');
    // Post-applyStateFull settle does NOT double-fetch
    assert.equal(sync.onStateFullSettled('codebuddy:linux-1', false, false), 'none');
  });

  it('resets lastVerifiedKey across machine switches even when both machines share a session key', () => {
    const sync = createLiveBodySync();
    sync.onStateFullStart();
    assert.equal(sync.onLiveKeyChange('codebuddy:shared-id', true, false), 'verify');
    assert.equal(sync.onStateFullSettled('codebuddy:shared-id', true, false), 'none');

    // Switch to another machine that happens to have the same session key
    sync.onMachineChange('machine-b');
    // Stale key during awaitingStateFull must not poison lastVerifiedKey
    assert.equal(sync.onLiveKeyChange('codebuddy:shared-id', true, false), 'none');

    sync.onStateFullStart();
    assert.equal(sync.onLiveKeyChange('codebuddy:shared-id', true, false), 'verify');
    assert.equal(sync.onStateFullSettled('codebuddy:shared-id', true, false), 'none');
  });

  it('handles same-machine state:full with unchanged key and clearing selectedAgentId', () => {
    const sync = createLiveBodySync();
    sync.onStateFullStart();
    assert.equal(sync.onLiveKeyChange('grok-build:g1', false, false), 'fetch');
    assert.equal(sync.onStateFullSettled('grok-build:g1', false, false), 'none');

    // Same-machine state:full with unchanged key: fetch if still uncached, none if cached
    sync.onStateFullStart();
    assert.equal(sync.onLiveKeyChange('grok-build:g1', false, false), 'none');
    assert.equal(sync.onStateFullSettled('grok-build:g1', false, false), 'fetch');

    sync.onStateFullStart();
    assert.equal(sync.onLiveKeyChange('grok-build:g1', true, false), 'none');
    assert.equal(sync.onStateFullSettled('grok-build:g1', true, false), 'none');

    // Clearing selectedAgentId (e.g. last machine deleted) does not hang awaitingStateFull
    sync.onMachineChange('');
    assert.equal(sync.isAwaitingStateFull(), false);
  });
});

describe('hybrid Linux web wiring guards', () => {
  it('calls selectMachine before setSelectedIde in both MachineList SessionSourceRow and openMachine', () => {
    const ml = readSource('packages/web/src/components/MachineList.tsx');

    const sourceRow = ml.slice(ml.indexOf('<SessionSourceRow'), ml.indexOf('{showCli &&'));
    assert.ok(sourceRow.includes('selectMachine(machine.agentId)'));
    assert.ok(sourceRow.includes('setSelectedIde(ide)'));
    assert.ok(
      sourceRow.indexOf('selectMachine(machine.agentId)') < sourceRow.indexOf('setSelectedIde(ide)'),
      'SessionSourceRow.onOpen must call selectMachine before setSelectedIde',
    );

    const openFn = ml.slice(ml.indexOf('function openMachine('), ml.indexOf('function SessionSourceRow('));
    assert.ok(openFn.includes('selectMachine(machine.agentId)'));
    assert.ok(openFn.includes('setSelectedIde(nextIde)'));
    assert.ok(
      openFn.lastIndexOf('selectMachine(machine.agentId)') < openFn.indexOf('setSelectedIde(nextIde)'),
      'openMachine must call selectMachine before setSelectedIde',
    );
  });

  it('wires createLiveBodySync in bind.ts to lift awaitingStateFull before applyStateFull and fetch uncached IDE switches', () => {
    const bind = readSource('packages/web/src/net/bind.ts');
    const stateFullHandler = bind.slice(
      bind.indexOf(`socket.on('state:full'`),
      bind.indexOf(`socket.on('state:patch'`),
    );
    assert.ok(
      stateFullHandler.includes('liveBodySync.onStateFullStart()')
      && stateFullHandler.indexOf('liveBodySync.onStateFullStart()') < stateFullHandler.indexOf('applyStateFull('),
      'state:full must reset awaitingStateFull before applyStateFull',
    );
    assert.match(stateFullHandler, /liveBodySync\.onStateFullSettled\(/);
    assert.match(bind, /liveBodySync\.onLiveKeyChange\(/);
    assert.match(bind, /liveBodySync\.onMachineChange\(state\.selectedAgentId\)/);
  });

  it('hides ModeModelPicker on read-only slots in Composer and gates read-only actions in CommandPalette', () => {
    const composer = readSource('packages/web/src/components/Composer.tsx');
    assert.match(composer, /\{!readOnlySlot && <ModeModelPicker \/>\}/);

    const palette = readSource('packages/web/src/components/CommandPalette.tsx');
    assert.match(palette, /const readOnlySlot = isReadOnlyIde\(selectedMachine, selectedIde\);/);
    assert.match(palette, /const canPickModel = !readOnlySlot &&/);
    assert.match(palette, /if \(!readOnlySlot\) \{[\s\S]*?id: 'op:new-chat'/);
    assert.match(palette, /if \(!readOnlySlot && !isLocalApiIde\(selectedIde\)\) \{[\s\S]*?w\.id\.startsWith\('content:'\)/);
    assert.match(palette, /if \(readOnlySlot\) \{[\s\S]*?markLocalActive\(selectedIde,[\s\S]*?socket\.emit\('session:get'/);
    const machineBlock = palette.slice(palette.indexOf('machines.forEach('), palette.indexOf(`id: \`mode:`));
    assert.match(machineBlock, /nextIdeForMachine\(m, selectedIde\)/);
    assert.ok(
      machineBlock.lastIndexOf('selectMachine(m.agentId)') < machineBlock.indexOf('setSelectedIde(nextIde)'),
      'CommandPalette machine switcher must call selectMachine before setSelectedIde',
    );
  });

  it('derives primitive boolean readOnlySlot inside Timeline Zustand selector', () => {
    const timeline = readSource('packages/web/src/components/Timeline.tsx');
    assert.match(
      timeline,
      /const readOnlySlot = useMachinesStore\(\s*s => isReadOnlyIde\(s\.machines\.find\(m => m\.agentId === s\.selectedAgentId\), selectedIde\),\s*\);/,
    );
    assert.doesNotMatch(timeline, /const selectedMachine = useMachinesStore\(/);
  });
});
