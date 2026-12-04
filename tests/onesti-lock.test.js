'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const Module = require('node:module');

// Provide a lightweight stub for the Homey runtime module during local unit tests
const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'homey') {
    class MockDevice extends EventEmitter {}
    class MockDriver extends EventEmitter {}
    class MockApp extends EventEmitter {}
    return { Device: MockDevice, Driver: MockDriver, App: MockApp };
  }
  return origLoad.call(this, request, parent, isMain);
};

const CommandQueue = require('../lib/CommandQueue');
const OnestiEventParser = require('../lib/OnestiEventParser');
const OnestiDoorLockCluster = require('../lib/OnestiDoorLockCluster');
const PinManager = require('../lib/PinManager');

test('OnestiDoorLockCluster extends DoorLockCluster with 0x0100 and 0x0101 attributes', () => {
  assert.equal(OnestiDoorLockCluster.ID, 0x0101);
  assert.equal(OnestiDoorLockCluster.NAME, 'doorLock');
  assert.equal(OnestiDoorLockCluster.ATTRIBUTES.lockState.id, 0x0000);
  assert.equal(OnestiDoorLockCluster.ATTRIBUTES.autoRelockTime.id, 0x0023);
  assert.equal(OnestiDoorLockCluster.ATTRIBUTES.soundVolume.id, 0x0024);
  assert.equal(OnestiDoorLockCluster.ATTRIBUTES.lastAction.id, 0x0100);
  assert.equal(OnestiDoorLockCluster.ATTRIBUTES.lastPinCode.id, 0x0101);
});

test('CommandQueue executes tasks strictly in FIFO order and recovers after errors', async () => {
  const q = new CommandQueue();
  const order = [];

  const p1 = q.enqueue(async () => {
    order.push('start-1');
    await q.sleep(15);
    order.push('end-1');
    return 'ok-1';
  });

  const p2 = q.enqueue(async () => {
    order.push('start-2');
    throw new Error('boom-2');
  });

  const p3 = q.enqueue(async () => {
    order.push('start-3');
    return 'ok-3';
  });

  assert.equal(await p1, 'ok-1');
  await assert.rejects(p2, /boom-2/);
  assert.equal(await p3, 'ok-3');
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'start-3']);
  q.destroy();
});

test('CommandQueue.destroy cancels pending sleeps and rejects new tasks', async () => {
  const q = new CommandQueue();
  const sleepPromise = q.sleep(5000);
  q.destroy();

  await assert.rejects(sleepPromise, /destroyed/);
  await assert.rejects(
    q.enqueue(async () => 1),
    /destroyed/,
  );
});

test('OnestiEventParser decodes packed 0x0100 actions, ZCL operation events, and raw codes', () => {
  // 0x03 = fingerprint, 0x02 = unlock, 0x0002 = userId 2
  assert.deepEqual(OnestiEventParser.parsePackedAction(0x03020002), {
    source: 'fingerprint',
    reason: 'unlock',
    userId: '2',
  });

  // 0x02 = keypad, 0x01 = lock, 0x0005 = userId 5
  assert.deepEqual(OnestiEventParser.parsePackedAction(0x02010005), {
    source: 'keypad',
    reason: 'lock',
    userId: '5',
  });

  // 0x00 = zigbee, 0x01 = lock, 0x0000 = userId 0
  assert.deepEqual(OnestiEventParser.parsePackedAction(0x00010000), {
    source: 'zigbee',
    reason: 'lock',
    userId: '0',
  });

  assert.equal(OnestiEventParser.parsePackedAction(-1), null);
  assert.equal(OnestiEventParser.parsePackedAction(0x02990001), null);

  // ZCL operationEventNotification
  assert.deepEqual(
    OnestiEventParser.parseOperationEvent({
      operationEventSource: 4,
      operationEventCode: 2,
      userId: 3,
    }),
    { source: 'fingerprint', reason: 'unlock', userId: '3' },
  );

  // Raw EasyCodeTouch codes
  assert.deepEqual(OnestiEventParser.parseRawActionCode(529), {
    source: 'fingerprint',
    reason: 'unlock',
    userId: '0',
  });
  assert.equal(OnestiEventParser.parseRawActionCode(9999), null);
});

test('OnestiEventParser preserves Onesti 0..100 battery scaling without dividing by 2', () => {
  assert.equal(OnestiEventParser.parseBatteryPercentage(100), 100);
  assert.equal(OnestiEventParser.parseBatteryPercentage(42), 42);
  assert.equal(OnestiEventParser.parseBatteryPercentage(0), 0);
  assert.equal(OnestiEventParser.parseBatteryPercentage(255), null);
  assert.equal(OnestiEventParser.parseBatteryPercentage(120), 100);
});

test('OnestiEventParser formats concise Norwegian and English action summaries', () => {
  assert.equal(
    OnestiEventParser.formatActionSummary({ source: 'fingerprint', reason: 'unlock', userId: '2' }, true),
    'Ulåst (Fingeravtrykk #2)',
  );
  assert.equal(
    OnestiEventParser.formatActionSummary({ source: 'zigbee', reason: 'lock', userId: '0' }, false),
    'Locked (Zigbee)',
  );
  assert.equal(
    OnestiEventParser.formatActionSummary({ source: 'self', reason: 'lock', userId: '0' }, true),
    'Låst (Autolås)',
  );
  assert.equal(
    OnestiEventParser.formatActionSummary({ source: 'self', reason: 'unlock', userId: '0' }, true),
    'Ulåst (Automatisk)',
  );
  assert.equal(
    OnestiEventParser.formatActionSummary({ source: 'self', reason: 'unlock', userId: '0' }, false),
    'Unlocked (Automatic)',
  );
});

/**
 * Helper to create a mocked EasyCodeTouchDevice instance for verifying
 * Zigbee command queuing, readback verification, retry, and isFirstInit gating.
 */
function createMockedDevice({ isFirstInit = false, settings = {} } = {}) {
  // Load after npm install has placed zigbee-clusters & homey-zigbeedriver
  const EasyCodeTouchDevice = require('../drivers/easycodetouch/device');

  const doorLock = new EventEmitter();
  const calls = [];
  doorLock.writeAttributes = async (attrs) => {
    calls.push({ op: 'writeAttributes', attrs });
  };
  doorLock.lockDoor = async (args) => {
    calls.push({ op: 'lockDoor', args });
  };
  doorLock.unlockDoor = async (args) => {
    calls.push({ op: 'unlockDoor', args });
  };
  doorLock.readAttributes = async (attrs) => {
    calls.push({ op: 'readAttributes', attrs });
    return { lockState: 'locked' };
  };
  doorLock.setPINCode = async (args) => {
    calls.push({ op: 'setPINCode', args });
    return { status: 0 };
  };
  doorLock.clearPINCode = async (args) => {
    calls.push({ op: 'clearPINCode', args });
    return { status: 0 };
  };
  doorLock.getPINCode = async (args) => {
    calls.push({ op: 'getPINCode', args });
    return { userId: args.userId, userStatus: 'occupiedEnabled', userType: 'unrestricted', pinCode: Buffer.from('1234', 'ascii') };
  };

  const powerCfg = new EventEmitter();
  powerCfg.readAttributes = async () => ({ batteryPercentageRemaining: 85 });

  const basic = new EventEmitter();
  basic.readAttributes = async (attrs) => {
    calls.push({ op: 'basicReadAttributes', attrs });
    return {
      swBuildId: '',
      appVersion: 9,
      dateCode: '20221114',
      hwVersion: 11,
      stackVersion: 10,
    };
  };

  const zclNode = {
    endpoints: {
      11: {
        clusters: {
          doorLock,
          powerConfiguration: powerCfg,
          basic,
        },
      },
    },
  };

  const capValues = {
    locked: false,
    auto_relock: false,
    measure_battery: 100,
    alarm_battery: false,
    last_lock_action: '',
  };

  const deviceSettings = {
    sound_volume: 'normal',
    battery_alarm_threshold: 20,
    command_spacing_seconds: 0.01,
    verify_delay_seconds: 0.01,
    day_mode_check_seconds: 0.01,
    fallback_poll_minutes: 0,
    firmware_version: 'App v9 (2022-11-14)',
    hardware_info: 'HW 11 · Stack 10',
    ...settings,
  };

  const events = {
    configureReportingCalls: 0,
    lockEvents: [],
    unresponsiveEvents: [],
    pinExpiredEvents: [],
    logs: [],
  };

  const store = {};

  const dev = Object.create(EasyCodeTouchDevice.prototype);
  dev.log = (...a) => {
    events.logs.push(a.join(' '));
  };
  dev.error = (...a) => {
    events.logs.push(a.join(' '));
  };
  dev.isFirstInit = () => isFirstInit;
  dev.hasCapability = () => true;
  dev.addCapability = async () => {};
  dev.getCapabilityValue = (cap) => capValues[cap];
  dev.setCapabilityValue = async (cap, val) => {
    capValues[cap] = val;
  };
  dev.getStoreValue = (key) => store[key];
  dev.setStoreValue = async (key, val) => {
    store[key] = val;
  };
  dev.getSetting = (key) => deviceSettings[key];
  dev.setSettings = async (patch) => {
    Object.assign(deviceSettings, patch);
  };
  dev.registerCapabilityListener = () => {};
  dev.configureAttributeReporting = async () => {
    events.configureReportingCalls += 1;
  };
  dev.homey = {
    i18n: { getLanguage: () => 'no' },
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
  };
  dev.driver = {
    triggerLockEvent: async (_d, tokens) => {
      events.lockEvents.push(tokens);
    },
    triggerLockUnresponsive: async (_d, tokens) => {
      events.unresponsiveEvents.push(tokens);
    },
    triggerPinExpired: async (_d, tokens) => {
      events.pinExpiredEvents.push(tokens);
    },
  };

  return {
    dev, zclNode, doorLock, powerCfg, basic, calls, capValues, deviceSettings, events, store,
  };
}

test('onNodeInit runs configureAttributeReporting ONLY on isFirstInit()', async () => {
  const first = createMockedDevice({ isFirstInit: true });
  await first.dev.onNodeInit({ zclNode: first.zclNode });
  assert.equal(first.events.configureReportingCalls, 1);
  assert.equal(first.capValues.measure_battery, 85);
  assert.equal(first.capValues.alarm_battery, false);
  await first.dev.onUninit();

  const restart = createMockedDevice({ isFirstInit: false });
  await restart.dev.onNodeInit({ zclNode: restart.zclNode });
  assert.equal(restart.events.configureReportingCalls, 0);
  await restart.dev.onUninit();
});

test('lockWithAutoRelock retries once when first readback is unlocked, then succeeds', async () => {
  const ctx = createMockedDevice({ isFirstInit: false });
  let reads = 0;
  ctx.doorLock.readAttributes = async () => {
    reads += 1;
    return { lockState: reads === 1 ? 'unlocked' : 'locked' };
  };

  await ctx.dev.onNodeInit({ zclNode: ctx.zclNode });
  await ctx.dev.lockWithAutoRelock();

  assert.equal(reads, 2);
  assert.equal(ctx.capValues.locked, true);
  assert.equal(ctx.capValues.auto_relock, true);
  assert.equal(ctx.events.unresponsiveEvents.length, 0);
  await ctx.dev.onUninit();
});

test('lockWithAutoRelock retries auto_relock once after locking when initial auto_relock write times out', async () => {
  const ctx = createMockedDevice({ isFirstInit: false });
  let writeAttempts = 0;
  ctx.doorLock.writeAttributes = async (attrs) => {
    ctx.calls.push({ op: 'writeAttributes', attrs });
    writeAttempts += 1;
    if (writeAttempts === 1) {
      throw new Error('Zigbee timeout');
    }
  };
  ctx.doorLock.readAttributes = async () => ({ lockState: 'locked' });

  await ctx.dev.onNodeInit({ zclNode: ctx.zclNode });
  await ctx.dev.lockWithAutoRelock();

  assert.equal(writeAttempts, 2);
  assert.equal(ctx.capValues.locked, true);
  assert.equal(ctx.capValues.auto_relock, true);
  assert.equal(ctx.events.unresponsiveEvents.length, 0);
  await ctx.dev.onUninit();
});

test('lockWithAutoRelock rejects and triggers lock_unresponsive when both attempts fail', async () => {
  const ctx = createMockedDevice({ isFirstInit: false });
  ctx.doorLock.readAttributes = async () => ({ lockState: 'unlocked' });

  await ctx.dev.onNodeInit({ zclNode: ctx.zclNode });
  await assert.rejects(() => ctx.dev.lockWithAutoRelock(), /remained unlocked/);

  assert.equal(ctx.capValues.locked, false);
  assert.equal(ctx.events.unresponsiveEvents.length, 1);
  assert.equal(ctx.events.unresponsiveEvents[0].operation, 'lock_with_auto_relock');
  await ctx.dev.onUninit();
});

test('unlockDayMode detects 7s hardware auto-relock and succeeds on retry', async () => {
  const ctx = createMockedDevice({ isFirstInit: false });
  ctx.capValues.locked = true;
  let reads = 0;
  ctx.doorLock.readAttributes = async () => {
    reads += 1;
    // read 1 (pre-check): locked; read 2 (after wait 1): locked (auto-relocked!);
    // read 3 (retry pre-check): locked; read 4 (after retry wait): unlocked!
    return { lockState: reads < 4 ? 'locked' : 'unlocked' };
  };

  await ctx.dev.onNodeInit({ zclNode: ctx.zclNode });
  await ctx.dev.unlockDayMode();

  assert.equal(ctx.capValues.locked, false);
  assert.equal(ctx.capValues.auto_relock, false);
  assert.equal(ctx.events.unresponsiveEvents.length, 0);
  await ctx.dev.onUninit();
});

test('battery report sets alarm_battery when at or below threshold', async () => {
  const ctx = createMockedDevice({ isFirstInit: false });
  await ctx.dev.onNodeInit({ zclNode: ctx.zclNode });

  ctx.powerCfg.emit('attr.batteryPercentageRemaining', 18);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(ctx.capValues.measure_battery, 18);
  assert.equal(ctx.capValues.alarm_battery, true);

  ctx.powerCfg.emit('attr.batteryPercentageRemaining', 95);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(ctx.capValues.measure_battery, 95);
  assert.equal(ctx.capValues.alarm_battery, false);

  await ctx.dev.onUninit();
});

test('PinManager enforces slot 1-2 protection, 4-8 digit PIN format, and duplicate rejection', () => {
  assert.throws(() => PinManager.validateSlotId(1), /protected Master\/Admin/);
  assert.throws(() => PinManager.validateSlotId(2), /protected Master\/Admin/);
  assert.equal(PinManager.validateSlotId(1, { allowAdminSlots: true }), 1);
  assert.equal(PinManager.validateSlotId(3), 3);
  assert.throws(() => PinManager.validateSlotId(51), /between 3 and 50/);

  assert.equal(PinManager.validatePin('482910'), '482910');
  assert.throws(() => PinManager.validatePin('123'), /4 to 8/);
  assert.throws(() => PinManager.validatePin('12ab'), /4 to 8/);
  assert.throws(
    () => PinManager.validatePin('482910', { 5: { slotId: 5, pin: '482910' } }, 6),
    /already assigned to slot #5/,
  );

  const rnd = PinManager.generateRandomPin(6, ['482910']);
  assert.match(rnd, /^\d{6}$/);
  assert.notEqual(rnd, '482910');

  assert.equal(PinManager.parseZclStatus({ status: 0 }).ok, true);
  assert.equal(PinManager.parseZclStatus({ status: 3 }).ok, false);
  assert.match(PinManager.parseZclStatus({ status: 3 }).message, /Duplicate/);
});

test('device.setPin / deletePin send ZCL commands, never log raw PIN, and resolve userName in events', async () => {
  const ctx = createMockedDevice({ isFirstInit: false });
  await ctx.dev.onNodeInit({ zclNode: ctx.zclNode });

  await ctx.dev.setPin({ slotId: 10, pin: '739152', name: 'Gjest' });

  const setCall = ctx.calls.find((c) => c.op === 'setPINCode');
  assert.ok(setCall);
  assert.equal(setCall.args.userId, 10);
  assert.equal(setCall.args.userStatus, 'occupiedEnabled');
  assert.equal(setCall.args.userType, 'unrestricted');
  assert.equal(setCall.args.pinCode.toString('ascii'), '739152');

  // Verify raw PIN digits NEVER appear in device logs
  assert.equal(
    ctx.events.logs.some((line) => line.includes('739152')),
    false,
  );

  // Trigger a keypad unlock by slot #10 -> verify friendly userName resolves
  ctx.doorLock.emit('attr.lastAction', 0x0202000a);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(ctx.capValues.last_lock_action, 'Ulåst (Kodepanel: Gjest)');
  assert.equal(ctx.events.lockEvents[0].userName, 'Gjest');

  // Delete PIN
  await ctx.dev.deletePin({ slotId: 10 });
  assert.ok(ctx.calls.some((c) => c.op === 'clearPINCode' && c.args.userId === 10));
  assert.equal(ctx.dev.getPinSlots().length, 0);

  await ctx.dev.onUninit();
});

test('expired temporary PIN is automatically deleted and triggers pin_expired (or lock_unresponsive on failure)', async () => {
  const ctx = createMockedDevice({ isFirstInit: false });
  await ctx.dev.onNodeInit({ zclNode: ctx.zclNode });

  // Schedule a temporary PIN expiring 1 hour from now, then evaluate expiry 2 hours later
  const futureExp = new Date(Date.now() + 3600 * 1000).toISOString();
  await ctx.dev.setPin({ slotId: 12, pin: '618429', name: 'Håndverker', expiresAt: futureExp });
  assert.equal(ctx.dev.getPinSlots().length, 1);

  await ctx.dev._processExpiredPins(Date.now() + 7200 * 1000);
  assert.equal(ctx.dev.getPinSlots().length, 0);
  assert.equal(ctx.events.pinExpiredEvents.length, 1);
  assert.deepEqual(ctx.events.pinExpiredEvents[0], { slotId: '12', userName: 'Håndverker' });

  // Test retry + lock_unresponsive if clearPINCode fails twice
  ctx.doorLock.clearPINCode = async () => {
    throw new Error('Zigbee timeout');
  };
  await ctx.dev.setPin({ slotId: 14, pin: '509381', name: 'Bud', expiresAt: futureExp });
  await ctx.dev._processExpiredPins(Date.now() + 7200 * 1000);
  assert.equal(ctx.dev.getPinSlots()[0].pendingDeletion, true);
  assert.equal(ctx.events.unresponsiveEvents.length, 0);

  await ctx.dev._processExpiredPins(Date.now() + 7260 * 1000);
  assert.equal(ctx.events.unresponsiveEvents.length, 1);
  assert.equal(ctx.events.unresponsiveEvents[0].operation, 'expire_pin_slot_14');

  await ctx.dev.onUninit();
});

test('auto-discovers active lock slots on use, supports local-only naming, and local-only removal', async () => {
  const ctx = createMockedDevice({ isFirstInit: false });
  await ctx.dev.onNodeInit({ zclNode: ctx.zclNode });

  // Simulate fingerprint unlock by pre-existing slot #2 (never added in Homey yet)
  ctx.doorLock.emit('attr.lastAction', 0x03020002);
  await new Promise((r) => setTimeout(r, 15));

  const discovered = ctx.dev.getPinSlots();
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].slotId, 2);
  assert.equal(discovered[0].discovered, true);
  assert.equal(discovered[0].hasPin, false);
  assert.equal(discovered[0].discoveredSource, 'fingerprint');
  assert.ok(discovered[0].lastUsedAt);

  // Rename slot #2 locally without sending any Zigbee command
  const callsBefore = ctx.calls.length;
  await ctx.dev.saveSlotLabel({ slotId: 2, name: 'Marta' });
  assert.equal(ctx.calls.length, callsBefore);
  assert.equal(ctx.dev.getPinSlots()[0].name, 'Marta');
  assert.equal(ctx.dev.getPinSlots()[0].discovered, false);

  // Remove locally without touching physical lock
  await ctx.dev.deletePin({ slotId: 2, localOnly: true });
  assert.equal(ctx.calls.length, callsBefore);
  assert.equal(ctx.dev.getPinSlots().length, 0);

  await ctx.dev.onUninit();
});

test('formatDeviceInfo formats Onesti Basic cluster attributes with and without swBuildId', () => {
  const EasyCodeTouchDevice = require('../drivers/easycodetouch/device');

  // Typical Onesti module where swBuildId is blank
  assert.deepEqual(
    EasyCodeTouchDevice.formatDeviceInfo({
      swBuildId: '',
      appVersion: 9,
      dateCode: '20221114',
      hwVersion: 11,
      stackVersion: 10,
    }),
    {
      firmwareVersion: 'App v9 (2022-11-14)',
      hardwareInfo: 'HW 11 · Stack 10',
    },
  );

  // Module with populated swBuildId (including trailing null bytes)
  assert.deepEqual(
    EasyCodeTouchDevice.formatDeviceInfo({
      swBuildId: '2.4.1\u0000',
      appVersion: 9,
      dateCode: '20221114',
      hwVersion: 11,
    }),
    {
      firmwareVersion: '2.4.1 (App v9, 2022-11-14)',
      hardwareInfo: 'HW 11',
    },
  );

  // Empty attributes
  assert.deepEqual(EasyCodeTouchDevice.formatDeviceInfo({}), {
    firmwareVersion: null,
    hardwareInfo: null,
  });
});

test('firmware info reads once when missing, skips when cached, and retries on wake-up after failure', async () => {
  // 1. Cached on restart -> zero Basic cluster reads
  const cached = createMockedDevice({ isFirstInit: false });
  await cached.dev.onNodeInit({ zclNode: cached.zclNode });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(cached.calls.filter((c) => c.op === 'basicReadAttributes').length, 0);
  await cached.dev.onUninit();

  // 2. Missing ("—") on upgrade -> reads once and populates Device Info settings
  const upgrade = createMockedDevice({
    isFirstInit: false,
    settings: { firmware_version: '—', hardware_info: '—' },
  });
  await upgrade.dev.onNodeInit({ zclNode: upgrade.zclNode });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(upgrade.calls.filter((c) => c.op === 'basicReadAttributes').length, 1);
  assert.equal(upgrade.deviceSettings.firmware_version, 'App v9 (2022-11-14)');
  assert.equal(upgrade.deviceSettings.hardware_info, 'HW 11 · Stack 10');
  await upgrade.dev.onUninit();

  // 3. Sleepy failure on boot -> retries on onEndDeviceAnnounce once cooldown elapses
  const sleepy = createMockedDevice({
    isFirstInit: false,
    settings: { firmware_version: '—', hardware_info: '—' },
  });
  let attempt = 0;
  sleepy.basic.readAttributes = async (attrs) => {
    sleepy.calls.push({ op: 'basicReadAttributes', attrs });
    attempt += 1;
    if (attempt === 1) throw new Error('Zigbee timeout');
    return {
      swBuildId: '', appVersion: 9, dateCode: '20221114', hwVersion: 11, stackVersion: 10,
    };
  };
  await sleepy.dev.onNodeInit({ zclNode: sleepy.zclNode });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sleepy.deviceSettings.firmware_version, '—');

  // Simulate cooldown elapsed and device waking up
  sleepy.dev._lastFirmwareAttemptMs = 0;
  sleepy.dev.onEndDeviceAnnounce();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sleepy.deviceSettings.firmware_version, 'App v9 (2022-11-14)');
  assert.equal(sleepy.calls.filter((c) => c.op === 'basicReadAttributes').length, 2);

  // Subsequent announces do NOT re-read once cached
  sleepy.dev._lastFirmwareAttemptMs = 0;
  sleepy.dev.onEndDeviceAnnounce();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(sleepy.calls.filter((c) => c.op === 'basicReadAttributes').length, 2);
  await sleepy.dev.onUninit();
});
