'use strict';

const Homey = require('homey');

class EasyCodeTouchDriver extends Homey.Driver {
  async onInit() {
    this.log('EasyCodeTouchDriver initialized');

    this._lockEventTrigger = this.homey.flow.getDeviceTriggerCard('lock_event');
    this._unresponsiveTrigger = this.homey.flow.getDeviceTriggerCard('lock_unresponsive');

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
  }

  /**
   * Trigger the device-scoped `lock_event` card.
   *
   * @param {Homey.Device} device
   * @param {{ source: string, userId: string, reason: string }} tokens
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
}

module.exports = EasyCodeTouchDriver;
