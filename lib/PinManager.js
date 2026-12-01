'use strict';

const crypto = require('crypto');

const MIN_ADMIN_SLOT = 1;
const MIN_USER_SLOT = 3;
const MAX_SLOT = 50;
const PIN_REGEX = /^\d{4,8}$/;

const TRIVIAL_PINS = new Set([
  '0000',
  '1111',
  '2222',
  '3333',
  '4444',
  '5555',
  '6666',
  '7777',
  '8888',
  '9999',
  '1234',
  '4321',
  '000000',
  '111111',
  '123456',
  '654321',
]);

const ZCL_PIN_STATUS_MESSAGES = {
  0: null,
  1: 'Lock rejected PIN command (general failure)',
  2: 'Lock PIN memory is full',
  3: 'Duplicate PIN code already exists on the lock',
};

class PinManager {
  /**
   * Validate a slot ID against master/admin slot protection rules.
   *
   * @param {number|string} rawSlotId
   * @param {{ allowAdminSlots?: boolean }} [options]
   * @returns {number}
   */
  static validateSlotId(rawSlotId, { allowAdminSlots = false } = {}) {
    const slotId = Number(rawSlotId);
    const minSlot = allowAdminSlots ? MIN_ADMIN_SLOT : MIN_USER_SLOT;

    if (!Number.isInteger(slotId) || slotId < minSlot || slotId > MAX_SLOT) {
      if (!allowAdminSlots && Number.isInteger(slotId) && slotId >= MIN_ADMIN_SLOT && slotId < MIN_USER_SLOT) {
        throw new Error(`Slot ${slotId} is a protected Master/Admin slot (1–2). Enable admin override to modify it.`);
      }
      throw new Error(`Slot ID must be an integer between ${minSlot} and ${MAX_SLOT}`);
    }

    return slotId;
  }

  /**
   * Validate a PIN string (4–8 ASCII digits) and check for local duplicates.
   *
   * @param {string} rawPin
   * @param {object} [existingSlots]
   * @param {number} [targetSlotId]
   * @returns {string}
   */
  static validatePin(rawPin, existingSlots = {}, targetSlotId = null) {
    const pin = String(rawPin ?? '').trim();
    if (!PIN_REGEX.test(pin)) {
      throw new Error('PIN code must be 4 to 8 numeric digits');
    }

    for (const entry of Object.values(existingSlots || {})) {
      if (!entry || entry.slotId === targetSlotId) continue;
      if (entry.pin && entry.pin === pin) {
        throw new Error(`This PIN code is already assigned to slot #${entry.slotId}`);
      }
    }

    return pin;
  }

  /**
   * Validate and sanitize a slot user name.
   *
   * @param {string} rawName
   * @param {number} slotId
   * @returns {string}
   */
  static normalizeName(rawName, slotId) {
    const trimmed = String(rawName ?? '').trim().slice(0, 40);
    return trimmed || `Bruker #${slotId}`;
  }

  /**
   * Interpret ZCL DoorLock setPINCode / clearPINCode response status byte.
   *
   * @param {object|number} response
   * @returns {{ ok: boolean, status: number, message: string | null }}
   */
  static parseZclStatus(response) {
    const status = typeof response === 'number' ? response : response?.status;
    if (status === undefined || status === null || status === 0) {
      return { ok: true, status: 0, message: null };
    }
    const message = ZCL_PIN_STATUS_MESSAGES[status] || `Lock returned ZCL error status ${status}`;
    return { ok: false, status, message };
  }

  /**
   * Generate a cryptographically random 4–8 digit PIN avoiding trivial or duplicate codes.
   *
   * @param {number} [length=6]
   * @param {string[]} [existingPins=[]]
   * @returns {string}
   */
  static generateRandomPin(length = 6, existingPins = []) {
    const len = Math.max(4, Math.min(8, Math.round(Number(length) || 6)));
    const taken = new Set((existingPins || []).map(String));
    const max = 10 ** len;

    for (let attempt = 0; attempt < 50; attempt += 1) {
      const candidate = String(crypto.randomInt(0, max)).padStart(len, '0');
      if (TRIVIAL_PINS.has(candidate)) continue;
      if (/^(\d)\1+$/.test(candidate)) continue;
      if (taken.has(candidate)) continue;
      return candidate;
    }

    // Fallback: guarantee return even in extreme edge case
    return String(crypto.randomInt(10 ** (len - 1), max));
  }

  /**
   * Return all slots whose expiry timestamp has passed or that are pending deletion.
   *
   * @param {object} slotsMap
   * @param {number} [nowMs=Date.now()]
   * @returns {Array<object>}
   */
  static getExpiredSlots(slotsMap, nowMs = Date.now()) {
    const expired = [];
    for (const entry of Object.values(slotsMap || {})) {
      if (!entry) continue;
      if (entry.pendingDeletion) {
        expired.push(entry);
        continue;
      }
      if (entry.expiresAt) {
        const expMs = Date.parse(entry.expiresAt);
        if (Number.isFinite(expMs) && expMs <= nowMs) {
          expired.push(entry);
        }
      }
    }
    return expired.sort((a, b) => a.slotId - b.slotId);
  }

  /**
   * Resolve friendly user name for a reported lock userId.
   *
   * @param {object} slotsMap
   * @param {string|number} userId
   * @returns {string}
   */
  static resolveUserName(slotsMap, userId) {
    if (userId === undefined || userId === null) return '';
    const key = String(userId);
    if (key === '0' || !slotsMap) return '';
    const entry = slotsMap[key];
    return entry && typeof entry.name === 'string' ? entry.name.trim() : '';
  }

  /**
   * Format sorted slot list for the App Settings UI.
   *
   * @param {object} slotsMap
   * @returns {Array<object>}
   */
  static listSlots(slotsMap) {
    return Object.values(slotsMap || {})
      .filter((entry) => entry && Number.isInteger(entry.slotId))
      .sort((a, b) => a.slotId - b.slotId)
      .map((entry) => ({
        slotId: entry.slotId,
        name: entry.name || `Bruker #${entry.slotId}`,
        pin: entry.pin || '',
        hasPin: Boolean(entry.pin),
        pinMasked: entry.pin ? '•'.repeat(entry.pin.length) : '',
        isAdmin: entry.slotId <= 2,
        discovered: Boolean(entry.discovered),
        discoveredSource: entry.discoveredSource || null,
        updatedAt: entry.updatedAt || null,
        lastUsedAt: entry.lastUsedAt || null,
        expiresAt: entry.expiresAt || null,
        pendingDeletion: Boolean(entry.pendingDeletion),
      }));
  }
}

module.exports = PinManager;
