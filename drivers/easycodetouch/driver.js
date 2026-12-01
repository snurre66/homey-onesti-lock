'use strict';

const Homey = require('homey');

class EasyCodeTouchDriver extends Homey.Driver {
  async onInit() {
    this.log('EasyCodeTouchDriver initialized');

    this._lockEventTrigger = this.homey.flow.getDeviceTriggerCard('lock_event');
    this._unresponsiveTrigger = this.homey.flow.getDeviceTriggerCard('lock_unresponsive');
    this._pinExpiredTrigger = this.homey.flow.getDeviceTriggerCard('pin_expired');

    this.homey.flow
      .getConditionCard('auto_relock_is_enabled')
      .registerRunListener(async (args) => {
        return Boolean(args.device.getCapabilityValue('auto_relock'));
      });

    this.homey.flow
      .getActionCard('set_auto_relock')
      .registerRunListener(async (args) => {
        await args.device.setAutoRelock(Boolean(args.enabled));
      });

    this.homey.flow
      .getActionCard('lock_with_auto_relock')
      .registerRunListener(async (args) => {
        await args.device.lockWithAutoRelock();
      });

    this.homey.flow
      .getActionCard('unlock_day_mode')
      .registerRunListener(async (args) => {
        await args.device.unlockDayMode();
      });

    this.homey.flow
      .getActionCard('set_pin')
      .registerRunListener(async (args) => {
        await args.device.setPin({
          slotId: args.slot,
          pin: args.pin,
          name: args.name,
          expiresAt: null,
          allowAdminSlots: false,
        });
      });

    this.homey.flow
      .getActionCard('set_temporary_pin')
      .registerRunListener(async (args) => {
        const hours = Number(args.hours);
        if (!Number.isFinite(hours) || hours < 1 || hours > 720) {
          throw new Error('Duration must be between 1 and 720 hours');
        }
        const expiresAt = new Date(Date.now() + hours * 3600 * 1000).toISOString();
        await args.device.setPin({
          slotId: args.slot,
          pin: args.pin,
          name: args.name,
          expiresAt,
          allowAdminSlots: false,
        });
      });

    this.homey.flow
      .getActionCard('delete_pin')
      .registerRunListener(async (args) => {
        await args.device.deletePin({
          slotId: args.slot,
          allowAdminSlots: false,
        });
      });
  }

  /**
   * Trigger the device-scoped `lock_event` card.
   *
   * @param {Homey.Device} device
   * @param {{ source: string, userId: string, userName: string, reason: string }} tokens
   */
  async triggerLockEvent(device, tokens) {
    if (!this._lockEventTrigger) return;
    await this._lockEventTrigger.trigger(device, tokens).catch((err) => {
      this.error('Failed to trigger lock_event:', err);
    });
  }

  /**
   * Trigger the device-scoped `lock_unresponsive` card.
   *
   * @param {Homey.Device} device
   * @param {{ operation: string, error: string }} tokens
   */
  async triggerLockUnresponsive(device, tokens) {
    if (!this._unresponsiveTrigger) return;
    await this._unresponsiveTrigger.trigger(device, tokens).catch((err) => {
      this.error('Failed to trigger lock_unresponsive:', err);
    });
  }

  /**
   * Trigger the device-scoped `pin_expired` card.
   *
   * @param {Homey.Device} device
   * @param {{ slotId: string, userName: string }} tokens
   */
  async triggerPinExpired(device, tokens) {
    if (!this._pinExpiredTrigger) return;
    await this._pinExpiredTrigger.trigger(device, tokens).catch((err) => {
      this.error('Failed to trigger pin_expired:', err);
    });
  }
}

module.exports = EasyCodeTouchDriver;
