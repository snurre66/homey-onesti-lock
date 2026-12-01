'use strict';

const { ZigBeeDevice } = require('homey-zigbeedriver');
const { CLUSTER } = require('zigbee-clusters');

require('../../lib/OnestiDoorLockCluster');
const CommandQueue = require('../../lib/CommandQueue');
const OnestiEventParser = require('../../lib/OnestiEventParser');

const SOUND_VOLUME_TO_ZCL = {
  off: 0,
  low: 1,
  normal: 2,
};

const SOUND_VOLUME_FROM_ZCL = {
  0: 'off',
  1: 'low',
  2: 'normal',
};

const EMPTY_PIN = Buffer.alloc(0);

class EasyCodeTouchDevice extends ZigBeeDevice {
  async onNodeInit({ zclNode }) {
    this._zclNode = zclNode;
    this._queue = new CommandQueue();
    this._fallbackPollTimer = null;
    this._lastEventFingerprint = null;
    this._lastEventTime = 0;

    // Locate endpoint carrying the DoorLock cluster (Onesti uses endpoint 11)
    this._doorLockEndpointId = this._resolveEndpointId(zclNode, CLUSTER.DOOR_LOCK.NAME, 11);
    this._powerEndpointId = this._resolveEndpointId(zclNode, CLUSTER.POWER_CONFIGURATION.NAME, 11);

    this._doorLockCluster = zclNode.endpoints[this._doorLockEndpointId]?.clusters?.[CLUSTER.DOOR_LOCK.NAME];
    this._powerCluster = zclNode.endpoints[this._powerEndpointId]?.clusters?.[CLUSTER.POWER_CONFIGURATION.NAME];

    if (!this._doorLockCluster) {
      this.error('DoorLock cluster not found on Zigbee node');
      return;
    }

    // Ensure capabilities exist when upgrading an already-paired device in the future
    await this._ensureCapabilities();

    // Register interactive capability listeners through the serialized CommandQueue
    this.registerCapabilityListener('locked', async (value) => {
      await this.setLockedVerified(Boolean(value));
    });

    this.registerCapabilityListener('auto_relock', async (value) => {
      await this.setAutoRelock(Boolean(value));
    });

    // Attach passive Zigbee listeners (safe on every boot — never hammers sleeping module)
    this._attachZigbeeListeners();

    // CRITICAL: Only configure attribute reporting on initial pairing (isFirstInit),
    // never on routine app restarts/updates, to prevent hanging the Onesti Zigbee module.
    if (this.isFirstInit()) {
      await this._configureInitialReporting();
    }

    // Start optional user-configured fallback poll (disabled by default: 0 min)
    this._setupFallbackPoll(this.getSetting('fallback_poll_minutes'));

    this.log(`EasyCodeTouch initialized on endpoint ${this._doorLockEndpointId} (firstInit=${this.isFirstInit()})`);
  }

  _resolveEndpointId(zclNode, clusterName, preferredId) {
    if (zclNode?.endpoints?.[preferredId]?.clusters?.[clusterName]) {
      return preferredId;
    }
    for (const [epId, ep] of Object.entries(zclNode?.endpoints || {})) {
      if (ep?.clusters?.[clusterName]) {
        return Number(epId);
      }
    }
    return preferredId;
  }

  async _ensureCapabilities() {
    const required = ['locked', 'auto_relock', 'measure_battery', 'alarm_battery', 'last_lock_action'];
    for (const cap of required) {
      if (!this.hasCapability(cap)) {
        await this.addCapability(cap).catch((err) => {
          this.error(`Failed to add capability ${cap}:`, err);
        });
      }
    }
  }

  _attachZigbeeListeners() {
    this._doorLockCluster.on('attr.lockState', (value) => {
      this._handleLockStateReport(value).catch((err) => this.error('lockState report error:', err));
    });

    this._doorLockCluster.on('attr.autoRelockTime', (value) => {
      this._handleAutoRelockReport(value).catch((err) => this.error('autoRelockTime report error:', err));
    });

    this._doorLockCluster.on('attr.soundVolume', (value) => {
      const mapped = SOUND_VOLUME_FROM_ZCL[value];
      if (mapped && this.getSetting('sound_volume') !== mapped) {
        this.setSettings({ sound_volume: mapped }).catch((err) => this.error('soundVolume sync error:', err));
      }
    });

    this._doorLockCluster.on('attr.lastAction', (value) => {
      const parsed = OnestiEventParser.parsePackedAction(value);
      if (parsed) {
        this._emitLockEvent(parsed).catch((err) => this.error('lastAction emit error:', err));
      }
    });

    this._doorLockCluster.on('operationEventNotification', (payload) => {
      const parsed = OnestiEventParser.parseOperationEvent(payload);
      if (parsed) {
        this._emitLockEvent(parsed).catch((err) => this.error('operationEvent emit error:', err));
      }
    });

    if (this._powerCluster) {
      this._powerCluster.on('attr.batteryPercentageRemaining', (value) => {
        this._handleBatteryReport(value).catch((err) => this.error('battery report error:', err));
      });
    }
  }

  async _configureInitialReporting() {
    try {
      await this.configureAttributeReporting([
        {
          endpointId: this._doorLockEndpointId,
          cluster: CLUSTER.DOOR_LOCK,
          attributeName: 'lockState',
          minInterval: 0,
          maxInterval: 3600,
          minChange: 0,
        },
        {
          endpointId: this._powerEndpointId,
          cluster: CLUSTER.POWER_CONFIGURATION,
          attributeName: 'batteryPercentageRemaining',
          minInterval: 3600,
          maxInterval: 43200,
          minChange: 1,
        },
      ]);
      this.log('Initial Zigbee attribute reporting configured');
    } catch (err) {
      this.error('Initial configureAttributeReporting failed (non-fatal):', err);
    }

    // Best-effort initial state snapshot on first pairing only
    try {
      const attrs = await this._doorLockCluster.readAttributes(['lockState', 'soundVolume']);
      if (attrs?.lockState !== undefined) await this._handleLockStateReport(attrs.lockState);
    } catch (err) {
      this.error('Initial DoorLock attribute read failed (non-fatal):', err);
    }

    if (this._powerCluster) {
      try {
        const powerAttrs = await this._powerCluster.readAttributes(['batteryPercentageRemaining']);
        if (powerAttrs?.batteryPercentageRemaining !== undefined) {
          await this._handleBatteryReport(powerAttrs.batteryPercentageRemaining);
        }
      } catch (err) {
        this.error('Initial battery read failed (non-fatal):', err);
      }
    }
  }

  async _handleLockStateReport(rawState) {
    let locked = null;
    if (rawState === 'locked' || rawState === 1) locked = true;
    else if (rawState === 'unlocked' || rawState === 2 || rawState === 'notFullyLocked' || rawState === 0) {
      locked = false;
    }

    if (locked === null) return;

    if (this.getCapabilityValue('locked') !== locked) {
      await this.setCapabilityValue('locked', locked);
      this.log(`lockState reported -> locked=${locked} (raw=${rawState})`);
    }
  }

  async _handleAutoRelockReport(rawSeconds) {
    if (typeof rawSeconds !== 'number' || !Number.isFinite(rawSeconds)) return;
    const enabled = rawSeconds > 0;
    if (this.getCapabilityValue('auto_relock') !== enabled) {
      await this.setCapabilityValue('auto_relock', enabled);
      this.log(`autoRelockTime reported -> auto_relock=${enabled} (raw=${rawSeconds})`);
    }
  }

  async _handleBatteryReport(rawValue) {
    const pct = OnestiEventParser.parseBatteryPercentage(rawValue);
    if (pct === null) return;

    if (this.getCapabilityValue('measure_battery') !== pct) {
      await this.setCapabilityValue('measure_battery', pct);
    }

    const threshold = this._getNumberSetting('battery_alarm_threshold', 20);
    const alarm = pct <= threshold;
    if (this.getCapabilityValue('alarm_battery') !== alarm) {
      await this.setCapabilityValue('alarm_battery', alarm);
    }
  }

  async _emitLockEvent(evt) {
    // Deduplicate when lock sends both packed attr 0x0100 and operationEventNotification
    const now = Date.now();
    const fp = `${evt.source}:${evt.reason}:${evt.userId}`;
    if (this._lastEventFingerprint === fp && now - this._lastEventTime < 2000) {
      return;
    }
    this._lastEventFingerprint = fp;
    this._lastEventTime = now;

    const isNorwegian = this._isNorwegian();
    const summary = OnestiEventParser.formatActionSummary(evt, isNorwegian);
    if (this.getCapabilityValue('last_lock_action') !== summary) {
      await this.setCapabilityValue('last_lock_action', summary).catch((err) => {
        this.error('Failed to update last_lock_action:', err);
      });
    }

    await this.driver.triggerLockEvent(this, {
      source: evt.source,
      userId: evt.userId,
      reason: evt.reason,
    });
  }

  _isNorwegian() {
    try {
      const lang = (this.homey?.i18n?.getLanguage?.() || '').toLowerCase();
      return lang === 'no' || lang === 'nb' || lang === 'nn';
    } catch (_) {
      return true;
    }
  }

  _getNumberSetting(key, fallback) {
    const val = Number(this.getSetting(key));
    return Number.isFinite(val) ? val : fallback;
  }

  async _writeAutoRelockRaw(enabled) {
    await this._doorLockCluster.writeAttributes({
      autoRelockTime: enabled ? 1 : 0,
    });
    if (this.getCapabilityValue('auto_relock') !== enabled) {
      await this.setCapabilityValue('auto_relock', enabled);
    }
  }

  async _sendLockCommandRaw(lock) {
    if (lock) {
      await this._doorLockCluster.lockDoor({ pinCode: EMPTY_PIN });
    } else {
      await this._doorLockCluster.unlockDoor({ pinCode: EMPTY_PIN });
    }
  }

  async _readPhysicalLockState() {
    const attrs = await this._doorLockCluster.readAttributes(['lockState']);
    const raw = attrs?.lockState;
    if (raw === 'locked' || raw === 1) return true;
    if (raw === 'unlocked' || raw === 2 || raw === 'notFullyLocked' || raw === 0) return false;
    throw new Error(`Unexpected lockState readback: ${String(raw)}`);
  }

  async _executeVerifiedLockOrUnlock(expectedLocked, operationName) {
    const verifyMs = this._getNumberSetting('verify_delay_seconds', 4) * 1000;
    const spacingMs = this._getNumberSetting('command_spacing_seconds', 6) * 1000;
    let lastError = null;

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await this._sendLockCommandRaw(expectedLocked);
        await this._queue.sleep(verifyMs);
        const actualLocked = await this._readPhysicalLockState();
        await this._handleLockStateReport(actualLocked ? 'locked' : 'unlocked');

        if (actualLocked === expectedLocked) {
          this.log(`${operationName} verified on attempt ${attempt} (locked=${actualLocked})`);
          return;
        }

        lastError = new Error(
          expectedLocked
            ? `Lock remained unlocked after attempt ${attempt}`
            : `Lock remained locked after attempt ${attempt}`,
        );
        this.error(lastError.message);
      } catch (err) {
        lastError = err;
        this.error(`${operationName} attempt ${attempt} failed:`, err.message || err);
      }

      if (attempt < 2) {
        await this._queue.sleep(spacingMs);
      }
    }

    const errMsg = lastError?.message || 'Unknown Zigbee verification failure';
    await this.driver.triggerLockUnresponsive(this, {
      operation: operationName,
      error: errMsg,
    });
    throw new Error(errMsg);
  }

  /**
   * Set auto-relock attribute through the serialized queue.
   *
   * @param {boolean} enabled
   */
  async setAutoRelock(enabled) {
    return this._queue.enqueue(async () => {
      try {
        await this._writeAutoRelockRaw(enabled);
        this.log(`auto_relock set to ${enabled}`);
      } catch (err) {
        await this.driver.triggerLockUnresponsive(this, {
          operation: 'set_auto_relock',
          error: err.message || String(err),
        });
        throw err;
      }
    });
  }

  /**
   * Lock or unlock with active readback verification and 1x internal retry.
   *
   * @param {boolean} locked
   */
  async setLockedVerified(locked) {
    return this._queue.enqueue(async () => {
      await this._executeVerifiedLockOrUnlock(locked, locked ? 'lock' : 'unlock');
    });
  }

  /**
   * Atomic action: enable auto-relock -> spacing -> lock -> readback verify (with 1x retry).
   */
  async lockWithAutoRelock() {
    return this._queue.enqueue(async () => {
      const spacingMs = this._getNumberSetting('command_spacing_seconds', 6) * 1000;
      const verifyMs = this._getNumberSetting('verify_delay_seconds', 4) * 1000;
      let lastError = null;

      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          try {
            await this._writeAutoRelockRaw(true);
          } catch (arErr) {
            // Never skip locking if auto_relock write glitches; log and proceed to lock
            this.error(`auto_relock(true) failed on attempt ${attempt}, continuing to lock:`, arErr.message || arErr);
          }

          await this._queue.sleep(spacingMs);
          await this._sendLockCommandRaw(true);
          await this._queue.sleep(verifyMs);

          const actualLocked = await this._readPhysicalLockState();
          await this._handleLockStateReport(actualLocked ? 'locked' : 'unlocked');

          if (actualLocked === true) {
            this.log(`lock_with_auto_relock verified on attempt ${attempt}`);
            return;
          }

          lastError = new Error(`Lock remained unlocked after lock_with_auto_relock attempt ${attempt}`);
          this.error(lastError.message);
        } catch (err) {
          lastError = err;
          this.error(`lock_with_auto_relock attempt ${attempt} failed:`, err.message || err);
        }

        if (attempt < 2) {
          await this._queue.sleep(spacingMs);
        }
      }

      const errMsg = lastError?.message || 'Lock failed verification';
      await this.driver.triggerLockUnresponsive(this, {
        operation: 'lock_with_auto_relock',
        error: errMsg,
      });
      throw new Error(errMsg);
    });
  }

  /**
   * Atomic day-mode action:
   * disable auto-relock -> spacing -> unlock if locked -> wait past 7s hardware timer -> verify open (with 1x retry).
   */
  async unlockDayMode() {
    return this._queue.enqueue(async () => {
      const spacingMs = this._getNumberSetting('command_spacing_seconds', 6) * 1000;
      const dayCheckMs = this._getNumberSetting('day_mode_check_seconds', 10) * 1000;
      let lastError = null;

      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          await this._writeAutoRelockRaw(false);
          await this._queue.sleep(spacingMs);

          // Check real state (or cached state if read fails) before unlocking
          let currentlyLocked = this.getCapabilityValue('locked');
          try {
            currentlyLocked = await this._readPhysicalLockState();
          } catch (_) {
            // Fall back to cached value
          }

          if (currentlyLocked !== false) {
            await this._sendLockCommandRaw(false);
          }

          // Wait past the EasyFingerTouch hardcoded 7-second auto-relock timer
          await this._queue.sleep(dayCheckMs);
          const actualLocked = await this._readPhysicalLockState();
          await this._handleLockStateReport(actualLocked ? 'locked' : 'unlocked');

          if (actualLocked === false) {
            this.log(`unlock_day_mode verified open on attempt ${attempt}`);
            return;
          }

          lastError = new Error(`Door auto-relocked during day mode attempt ${attempt}`);
          this.error(lastError.message);
        } catch (err) {
          lastError = err;
          this.error(`unlock_day_mode attempt ${attempt} failed:`, err.message || err);
        }

        if (attempt < 2) {
          await this._queue.sleep(spacingMs);
        }
      }

      const errMsg = lastError?.message || 'Day mode unlock failed verification';
      await this.driver.triggerLockUnresponsive(this, {
        operation: 'unlock_day_mode',
        error: errMsg,
      });
      throw new Error(errMsg);
    });
  }

  async onSettings({ newSettings, changedKeys }) {
    if (changedKeys.includes('sound_volume')) {
      const zclVolume = SOUND_VOLUME_TO_ZCL[newSettings.sound_volume];
      if (zclVolume !== undefined && this._doorLockCluster) {
        await this._queue.enqueue(async () => {
          await this._doorLockCluster.writeAttributes({ soundVolume: zclVolume });
        });
      }
    }

    if (changedKeys.includes('battery_alarm_threshold')) {
      const pct = this.getCapabilityValue('measure_battery');
      if (typeof pct === 'number') {
        const alarm = pct <= Number(newSettings.battery_alarm_threshold);
        if (this.getCapabilityValue('alarm_battery') !== alarm) {
          await this.setCapabilityValue('alarm_battery', alarm);
        }
      }
    }

    if (changedKeys.includes('fallback_poll_minutes')) {
      this._setupFallbackPoll(newSettings.fallback_poll_minutes);
    }
  }

  _setupFallbackPoll(minutesRaw) {
    if (this._fallbackPollTimer) {
      this.homey.clearInterval(this._fallbackPollTimer);
      this._fallbackPollTimer = null;
    }

    const minutes = Number(minutesRaw);
    if (!Number.isFinite(minutes) || minutes <= 0) return;

    this._fallbackPollTimer = this.homey.setInterval(() => {
      this._queue
        .enqueue(async () => {
          const actualLocked = await this._readPhysicalLockState();
          await this._handleLockStateReport(actualLocked ? 'locked' : 'unlocked');
        })
        .catch((err) => {
          this.error('Fallback lockState poll failed:', err.message || err);
        });
    }, minutes * 60 * 1000);
  }

  async onUninit() {
    if (this._fallbackPollTimer) {
      this.homey.clearInterval(this._fallbackPollTimer);
      this._fallbackPollTimer = null;
    }
    if (this._queue) {
      this._queue.destroy();
    }
  }

  async onDeleted() {
    await this.onUninit();
  }
}

module.exports = EasyCodeTouchDevice;
