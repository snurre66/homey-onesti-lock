'use strict';

const PinManager = require('./lib/PinManager');

function getLockDevice(homey, deviceId) {
  const driver = homey.drivers.getDriver('easycodetouch');
  const device = driver.getDevices().find((d) => d.getData()?.id === deviceId || d.getId?.() === deviceId);
  if (!device) {
    throw new Error('Door lock device not found');
  }
  return device;
}

function getHomeyTimezone(homey) {
  try {
    if (homey?.clock && typeof homey.clock.getTimezone === 'function') {
      const tz = homey.clock.getTimezone();
      if (tz && typeof tz === 'string' && tz.trim()) return tz.trim();
    }
  } catch (_) {}
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

module.exports = {
  async getLocks({ homey }) {
    const driver = homey.drivers.getDriver('easycodetouch');
    const timezone = getHomeyTimezone(homey);
    const locks = driver.getDevices().map((device) => ({
      id: device.getId ? device.getId() : device.getData()?.id,
      name: device.getName(),
      available: device.getAvailable(),
      locked: device.getCapabilityValue('locked'),
      autoRelock: device.getCapabilityValue('auto_relock'),
      battery: device.getCapabilityValue('measure_battery'),
      lastAction: device.getCapabilityValue('last_lock_action'),
      pins: device.getPinSlots(),
    }));
    return { timezone, locks };
  },

  async getPins({ homey, params }) {
    const device = getLockDevice(homey, params.deviceId);
    return {
      timezone: getHomeyTimezone(homey),
      pins: device.getPinSlots(),
    };
  },

  async setPin({ homey, params, body }) {
    const device = getLockDevice(homey, params.deviceId);
    const {
      slotId,
      pin,
      name,
      expiresAt = null,
      allowAdminSlots = false,
    } = body || {};

    const saved = await device.setPin({
      slotId,
      pin,
      name,
      expiresAt,
      allowAdminSlots: Boolean(allowAdminSlots),
    });

    return {
      saved,
      pins: device.getPinSlots(),
    };
  },

  async saveSlotLabel({ homey, params, body }) {
    const device = getLockDevice(homey, params.deviceId);
    const saved = await device.saveSlotLabel({
      slotId: params.slotId,
      name: body?.name || '',
    });
    return {
      saved,
      pins: device.getPinSlots(),
    };
  },

  async deletePin({ homey, params, query }) {
    const device = getLockDevice(homey, params.deviceId);
    const allowAdminSlots = query?.allowAdminSlots === 'true' || query?.allowAdminSlots === true;
    const localOnly = query?.localOnly === 'true' || query?.localOnly === true;
    await device.deletePin({
      slotId: params.slotId,
      allowAdminSlots,
      localOnly,
    });
    return {
      deletedSlotId: Number(params.slotId),
      localOnly,
      pins: device.getPinSlots(),
    };
  },

  async generatePin({ homey, query }) {
    const length = Number(query?.length) || 6;
    const driver = homey.drivers.getDriver('easycodetouch');
    const existingPins = [];
    for (const dev of driver.getDevices()) {
      for (const slot of dev.getPinSlots()) {
        if (slot.pin) existingPins.push(slot.pin);
      }
    }
    return {
      pin: PinManager.generateRandomPin(length, existingPins),
    };
  },
};
