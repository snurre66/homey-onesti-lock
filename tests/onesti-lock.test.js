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

  const powerCfg = new EventEmitter();
  powerCfg.readAttributes = async () => ({ batteryPercentageRemaining: 85 });

  const zclNode = {
    endpoints: {
      11: {
        clusters: {
          doorLock,
          powerConfiguration: powerCfg,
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
    ...settings,
  };

  const events = {
    configureReportingCalls: 0,
    lockEvents: [],
    unresponsiveEvents: [],
  };

  const dev = Object.create(EasyCodeTouchDevice.prototype);
  dev.log = () => {};
  dev.error = () => {};
  dev.isFirstInit = () => isFirstInit;
  dev.hasCapability = () => true;
  dev.addCapability = async () => {};
  dev.getCapabilityValue = (cap) => capValues[cap];
  dev.setCapabilityValue = async (cap, val) => {
    capValues[cap] = val;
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
  };
  dev.driver = {
    triggerLockEvent: async (_d, tokens) => {
      events.lockEvents.push(tokens);
    },
    triggerLockUnresponsive: async (_d, tokens) => {
      events.unresponsiveEvents.push(tokens);
    },
  };

  return { dev, zclNode, doorLock, powerCfg, calls, capValues, events };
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
