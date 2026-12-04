'use strict';

const { ZigBeeDevice } = require('homey-zigbeedriver');
const { CLUSTER } = require('zigbee-clusters');

require('../../lib/OnestiDoorLockCluster');
const CommandQueue = require('../../lib/CommandQueue');
const OnestiEventParser = require('../../lib/OnestiEventParser');
const PinManager = require('../../lib/PinManager');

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
const PIN_STORE_KEY = 'pin_slots';
const BASIC_INFO_ATTRIBUTES = ['swBuildId', 'appVersion', 'dateCode', 'hwVersion', 'stackVersion'];
const FIRMWARE_RETRY_COOLDOWN_MS = 5 * 60 * 1000;

class EasyCodeTouchDevice extends ZigBeeDevice {
  static _cleanZclString(val) {
    if (typeof val !== 'string') return '';
    return val.split('\u0000').join('').trim();
  }

  static _formatDateCode(rawDate) {
    const cleaned = EasyCodeTouchDevice._cleanZclString(rawDate);
    if (/^\d{8}$/.test(cleaned)) {
      return `${cleaned.slice(0, 4)}-${cleaned.slice(4, 6)}-${cleaned.slice(6, 8)}`;
    }
    return cleaned;
  }

  static formatDeviceInfo(attrs = {}) {
    const swBuildId = EasyCodeTouchDevice._cleanZclString(attrs.swBuildId);
    const dateCode = EasyCodeTouchDevice._formatDateCode(attrs.dateCode);
    const appVersion = typeof attrs.appVersion === 'number' && Number.isFinite(attrs.appVersion)
      ? `App v${attrs.appVersion}`
      : '';

    let firmwareVersion = null;
    if (swBuildId) {
      const extras = [appVersion, dateCode].filter(Boolean);
      firmwareVersion = extras.length > 0 ? `${swBuildId} (${extras.join(', ')})` : swBuildId;
    } else if (appVersion && dateCode) {
      firmwareVersion = `${appVersion} (${dateCode})`;
    } else if (appVersion) {
      firmwareVersion = appVersion;
    } else if (dateCode) {
      firmwareVersion = dateCode;
    }

    const hwParts = [];
    if (typeof attrs.hwVersion === 'number' && Number.isFinite(attrs.hwVersion)) {
      hwParts.push(`HW ${attrs.hwVersion}`);
    }
    if (typeof attrs.stackVersion === 'number' && Number.isFinite(attrs.stackVersion)) {
      hwParts.push(`Stack ${attrs.stackVersion}`);
    }
    const hardwareInfo = hwParts.length > 0 ? hwParts.join(' · ') : null;

    return { firmwareVersion, hardwareInfo };
  }

  async onNodeInit({ zclNode }) {
    this._zclNode = zclNode;
    this._queue = new CommandQueue();
    this._fallbackPollTimer = null;
    this._expiryInterval = null;
    this._bootExpiryTimer = null;
    this._processingExpiry = false;
    this._firmwareFetching = false;
    this._lastFirmwareAttemptMs = 0;
    this._firmwareFetchNeeded = false;
    this._lastEventFingerprint = null;
    this._lastEventTime = 0;

    // Load persisted PIN slot metadata (masked codes, friendly names, expiry timestamps)
    this._pinSlots = this._loadPinSlotsFromStore();

    // Locate endpoints carrying the DoorLock, PowerConfiguration, and Basic clusters (Onesti uses endpoint 11)
    this._doorLockEndpointId = this._resolveEndpointId(zclNode, CLUSTER.DOOR_LOCK.NAME, 11);
    this._powerEndpointId = this._resolveEndpointId(zclNode, CLUSTER.POWER_CONFIGURATION.NAME, 11);
    this._basicEndpointId = this._resolveEndpointId(zclNode, CLUSTER.BASIC.NAME, 11);

    this._doorLockCluster = zclNode.endpoints[this._doorLockEndpointId]?.clusters?.[CLUSTER.DOOR_LOCK.NAME];
    this._powerCluster = zclNode.endpoints[this._powerEndpointId]?.clusters?.[CLUSTER.POWER_CONFIGURATION.NAME];
    this._basicCluster = zclNode.endpoints[this._basicEndpointId]?.clusters?.[CLUSTER.BASIC.NAME];

    if (!this._doorLockCluster) {
      this.error('DoorLock cluster not found on Zigbee node');
      return;
    }

    // Ensure capabilities exist when upgrading an already-paired device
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
    } else if (!this._hasCachedFirmwareInfo() && this._basicCluster) {
      // Populate firmware info once for already-paired devices upgrading from an older version
      this._firmwareFetchNeeded = true;
      this._scheduleDeviceInfoRead();
    }

    // Start optional user-configured fallback poll (disabled by default: 0 min)
    this._setupFallbackPoll(this.getSetting('fallback_poll_minutes'));

    // Start reboot-safe temporary PIN expiry scheduler
    this._startPinExpiryScheduler();

    this.log(`EasyCodeTouch initialized on endpoint ${this._doorLockEndpointId} (firstInit=${this.isFirstInit()})`);
  }

  onEndDeviceAnnounce() {
    if (typeof super.onEndDeviceAnnounce === 'function') {
      super.onEndDeviceAnnounce();
    }
    if (this._firmwareFetchNeeded && !this._hasCachedFirmwareInfo()) {
      this._scheduleDeviceInfoRead();
    }
  }

  _hasCachedFirmwareInfo() {
    const fw = this.getSetting('firmware_version');
    return typeof fw === 'string' && fw.trim() !== '' && fw.trim() !== '—';
  }

  _scheduleDeviceInfoRead() {
    if (!this._basicCluster || this._firmwareFetching || this._hasCachedFirmwareInfo()) return;
    const now = Date.now();
    if (now - this._lastFirmwareAttemptMs < FIRMWARE_RETRY_COOLDOWN_MS) return;

    this._readAndStoreDeviceInfo({ queued: true }).catch(() => {});
  }

  async _readAndStoreDeviceInfo({ queued = true } = {}) {
    if (!this._basicCluster || this._firmwareFetching) return false;
    this._firmwareFetching = true;
    this._lastFirmwareAttemptMs = Date.now();

    const doRead = async () => {
      let attrs;
      try {
        attrs = await this._basicCluster.readAttributes(BASIC_INFO_ATTRIBUTES);
      } catch (err) {
        if (/unsupported/i.test(String(err?.message || err))) {
          attrs = await this._basicCluster.readAttributes(['appVersion', 'dateCode', 'hwVersion', 'stackVersion']);
        } else {
          throw err;
        }
      }

      const { firmwareVersion, hardwareInfo } = EasyCodeTouchDevice.formatDeviceInfo(attrs || {});
      const patch = {};
      if (firmwareVersion && this.getSetting('firmware_version') !== firmwareVersion) {
        patch.firmware_version = firmwareVersion;
      }
      if (hardwareInfo && this.getSetting('hardware_info') !== hardwareInfo) {
        patch.hardware_info = hardwareInfo;
      }

      if (Object.keys(patch).length > 0) {
        await this.setSettings(patch);
        this.log(`Device info updated: firmware=${patch.firmware_version || this.getSetting('firmware_version')}, hw=${patch.hardware_info || this.getSetting('hardware_info')}`);
      }

      if (firmwareVersion) {
        this._firmwareFetchNeeded = false;
        return true;
      }
      return false;
    };

    try {
      return queued && this._queue ? await this._queue.enqueue(doRead) : await doRead();
    } catch (err) {
      this._firmwareFetchNeeded = !this._hasCachedFirmwareInfo();
      this.log('Device firmware info read deferred (non-fatal):', err?.message || err);
      return false;
    } finally {
      this._firmwareFetching = false;
    }
  }

  _loadPinSlotsFromStore() {
    try {
      const stored = this.getStoreValue(PIN_STORE_KEY);
      if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
        return { ...stored };
      }
    } catch (_) {}
    return {};
  }

  async _savePinSlotsToStore() {
    await this.setStoreValue(PIN_STORE_KEY, this._pinSlots);
  }

  _startPinExpiryScheduler() {
    if (this._bootExpiryTimer) {
      this.homey.clearTimeout(this._bootExpiryTimer);
      this._bootExpiryTimer = null;
    }
    if (this._expiryInterval) {
      this.homey.clearInterval(this._expiryInterval);
      this._expiryInterval = null;
    }

    // Check shortly after boot in case a temporary PIN expired while Homey was rebooting
    this._bootExpiryTimer = this.homey.setTimeout(() => {
      this._bootExpiryTimer = null;
      this._processExpiredPins().catch((err) => this.error('Boot PIN expiry check error:', err.message || err));
    }, 5000);

    // Check every 60 seconds for expired guest PINs (no Zigbee traffic unless a slot actually expires)
    this._expiryInterval = this.homey.setInterval(() => {
      this._processExpiredPins().catch((err) => this.error('PIN expiry check error:', err.message || err));
    }, 60 * 1000);
  }

  async _processExpiredPins(nowMs = Date.now()) {
    if (this._processingExpiry || !this._doorLockCluster) return;
    const expired = PinManager.getExpiredSlots(this._pinSlots, nowMs);
    if (expired.length === 0) return;

    this._processingExpiry = true;
    try {
      for (const entry of expired) {
        const key = String(entry.slotId);
        try {
          await this.deletePin({
            slotId: entry.slotId,
            allowAdminSlots: entry.slotId <= 2,
          });
          this.log(`Expired temporary PIN automatically removed from slot #${entry.slotId}`);
          if (typeof this.driver.triggerPinExpired === 'function') {
            await this.driver.triggerPinExpired(this, {
              slotId: key,
              userName: entry.name || `Bruker #${entry.slotId}`,
            });
          }
        } catch (err) {
          const failCount = (entry.deleteFailCount || 0) + 1;
          this._pinSlots[key] = {
            ...entry,
            pendingDeletion: true,
            deleteFailCount: failCount,
          };
          await this._savePinSlotsToStore().catch(() => {});
          this.error(`Failed to delete expired PIN on slot #${entry.slotId} (attempt ${failCount}):`, err.message || err);

          if (failCount === 2) {
            await this.driver.triggerLockUnresponsive(this, {
              operation: `expire_pin_slot_${entry.slotId}`,
              error: err.message || String(err),
            });
          }
        }
      }
    } finally {
      this._processingExpiry = false;
    }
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

    if (this._basicCluster) {
      await this._readAndStoreDeviceInfo({ queued: false });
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

    if (this._firmwareFetchNeeded && !this._hasCachedFirmwareInfo()) {
      this._scheduleDeviceInfoRead();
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

    // Auto-discover active slots reported by the lock (1..50) and record lastUsedAt
    await this._trackDiscoveredUser(evt).catch((err) => {
      this.error('Auto-discover user slot error:', err.message || err);
    });

    const userName = PinManager.resolveUserName(this._pinSlots, evt.userId);
    const isNorwegian = this._isNorwegian();
    const summary = OnestiEventParser.formatActionSummary(evt, isNorwegian, userName);
    if (this.getCapabilityValue('last_lock_action') !== summary) {
      await this.setCapabilityValue('last_lock_action', summary).catch((err) => {
        this.error('Failed to update last_lock_action:', err);
      });
    }

    await this.driver.triggerLockEvent(this, {
      source: evt.source,
      userId: evt.userId,
      userName,
      reason: evt.reason,
    });

    if (this._firmwareFetchNeeded && !this._hasCachedFirmwareInfo()) {
      this._scheduleDeviceInfoRead();
    }
  }

  async _trackDiscoveredUser(evt) {
    const slotNum = Number(evt?.userId);
    if (!Number.isInteger(slotNum) || slotNum < 1 || slotNum > 50) return;

    const key = String(slotNum);
    const nowIso = new Date().toISOString();
    const existing = this._pinSlots[key];

    if (existing) {
      this._pinSlots[key] = { ...existing, lastUsedAt: nowIso };
      await this._savePinSlotsToStore();
      return;
    }

    const isNo = this._isNorwegian();
    const defaultName = isNo ? `Oppdaget #${slotNum}` : `Discovered #${slotNum}`;
    this._pinSlots[key] = {
      slotId: slotNum,
      name: defaultName,
      pin: '',
      discovered: true,
      discoveredSource: evt.source || 'unknown',
      updatedAt: nowIso,
      lastUsedAt: nowIso,
      expiresAt: null,
      pendingDeletion: false,
      deleteFailCount: 0,
    };
    await this._savePinSlotsToStore();
    this.log(`Auto-discovered active lock user slot #${slotNum} via ${evt.source}`);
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
   * Return sorted list of stored PIN slots for the Settings UI.
   */
  getPinSlots() {
    return PinManager.listSlots(this._pinSlots);
  }

  /**
   * Program a PIN code onto the physical lock via Zigbee DoorLock setPINCode.
   * Never logs raw PIN digits.
   *
   * @param {{ slotId: number|string, pin: string, name?: string, expiresAt?: string|null, allowAdminSlots?: boolean }} params
   */
  async setPin({
    slotId, pin, name = '', expiresAt = null, allowAdminSlots = false,
  }) {
    const validSlot = PinManager.validateSlotId(slotId, { allowAdminSlots });
    const validPin = PinManager.validatePin(pin, this._pinSlots, validSlot);
    const cleanName = PinManager.normalizeName(name, validSlot);

    let normalizedExpiry = null;
    if (expiresAt) {
      const expMs = Date.parse(expiresAt);
      if (!Number.isFinite(expMs) || expMs <= Date.now()) {
        throw new Error('Expiry timestamp must be a valid future date/time');
      }
      normalizedExpiry = new Date(expMs).toISOString();
    }

    return this._queue.enqueue(async () => {
      if (!this._doorLockCluster) {
        throw new Error('DoorLock cluster is not available');
      }

      const response = await this._doorLockCluster.setPINCode({
        userId: validSlot,
        userStatus: 'occupiedEnabled',
        userType: validSlot <= 2 ? 'masterUser' : 'unrestricted',
        pinCode: Buffer.from(validPin, 'ascii'),
      });

      const statusInfo = PinManager.parseZclStatus(response);
      if (!statusInfo.ok) {
        throw new Error(statusInfo.message);
      }

      this._pinSlots[String(validSlot)] = {
        slotId: validSlot,
        name: cleanName,
        pin: validPin,
        discovered: false,
        discoveredSource: this._pinSlots[String(validSlot)]?.discoveredSource || null,
        updatedAt: new Date().toISOString(),
        lastUsedAt: this._pinSlots[String(validSlot)]?.lastUsedAt || null,
        expiresAt: normalizedExpiry,
        pendingDeletion: false,
        deleteFailCount: 0,
      };
      await this._savePinSlotsToStore();

      this.log(`PIN programmed on slot #${validSlot} (${cleanName}, digits=${validPin.length}, expires=${normalizedExpiry || 'never'})`);
      return PinManager.listSlots({ [String(validSlot)]: this._pinSlots[String(validSlot)] })[0];
    });
  }

  /**
   * Save or rename a slot label locally in Homey without sending any Zigbee command.
   * Safe for any slot 1..50 (including existing keypad/fingerprint/master codes).
   *
   * @param {{ slotId: number|string, name: string }} params
   */
  async saveSlotLabel({ slotId, name }) {
    const validSlot = PinManager.validateSlotId(slotId, { allowAdminSlots: true });
    const cleanName = PinManager.normalizeName(name, validSlot);
    const key = String(validSlot);
    const existing = this._pinSlots[key] || {};

    this._pinSlots[key] = {
      slotId: validSlot,
      name: cleanName,
      pin: existing.pin || '',
      discovered: false,
      discoveredSource: existing.discoveredSource || null,
      updatedAt: new Date().toISOString(),
      lastUsedAt: existing.lastUsedAt || null,
      expiresAt: existing.expiresAt || null,
      pendingDeletion: Boolean(existing.pendingDeletion),
      deleteFailCount: existing.deleteFailCount || 0,
    };
    await this._savePinSlotsToStore();
    this.log(`Saved local label for slot #${validSlot} (${cleanName})`);
    return PinManager.listSlots({ [key]: this._pinSlots[key] })[0];
  }

  /**
   * Delete a PIN code from the physical lock via Zigbee DoorLock clearPINCode,
   * or remove only the local label entry when `localOnly: true`.
   *
   * @param {{ slotId: number|string, allowAdminSlots?: boolean, localOnly?: boolean }} params
   */
  async deletePin({ slotId, allowAdminSlots = false, localOnly = false }) {
    if (localOnly) {
      const validSlot = PinManager.validateSlotId(slotId, { allowAdminSlots: true });
      delete this._pinSlots[String(validSlot)];
      await this._savePinSlotsToStore();
      this.log(`Removed local label entry for slot #${validSlot} (lock unchanged)`);
      return { slotId: validSlot, deleted: true, localOnly: true };
    }

    const validSlot = PinManager.validateSlotId(slotId, { allowAdminSlots });

    return this._queue.enqueue(async () => {
      if (!this._doorLockCluster) {
        throw new Error('DoorLock cluster is not available');
      }

      const response = await this._doorLockCluster.clearPINCode({
        userId: validSlot,
      });

      const statusInfo = PinManager.parseZclStatus(response);
      if (!statusInfo.ok) {
        throw new Error(statusInfo.message);
      }

      delete this._pinSlots[String(validSlot)];
      await this._savePinSlotsToStore();

      this.log(`PIN deleted from slot #${validSlot}`);
      return { slotId: validSlot, deleted: true, localOnly: false };
    });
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
      let autoRelockConfirmed = false;

      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          if (!autoRelockConfirmed) {
            try {
              await this._writeAutoRelockRaw(true);
              autoRelockConfirmed = true;
            } catch (arErr) {
              // Never skip locking if auto_relock write glitches; log and proceed to lock
              this.error(`auto_relock(true) failed on attempt ${attempt}, continuing to lock:`, arErr.message || arErr);
            }
          }

          await this._queue.sleep(spacingMs);
          await this._sendLockCommandRaw(true);
          await this._queue.sleep(verifyMs);

          const actualLocked = await this._readPhysicalLockState();
          await this._handleLockStateReport(actualLocked ? 'locked' : 'unlocked');

          if (actualLocked === true) {
            if (!autoRelockConfirmed) {
              try {
                await this._queue.sleep(spacingMs);
                await this._writeAutoRelockRaw(true);
                autoRelockConfirmed = true;
                this.log('auto_relock(true) succeeded on post-lock retry');
              } catch (postArErr) {
                this.error('auto_relock(true) post-lock retry failed (door is verified locked):', postArErr.message || postArErr);
              }
            }
            this.log(`lock_with_auto_relock verified on attempt ${attempt} (auto_relock=${autoRelockConfirmed})`);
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
    if (this._bootExpiryTimer) {
      this.homey.clearTimeout(this._bootExpiryTimer);
      this._bootExpiryTimer = null;
    }
    if (this._expiryInterval) {
      this.homey.clearInterval(this._expiryInterval);
      this._expiryInterval = null;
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
