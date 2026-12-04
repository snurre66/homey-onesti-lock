'use strict';

const PACKED_SOURCE_MAP = {
  '00': 'zigbee',
  '02': 'keypad',
  '03': 'fingerprint',
  '04': 'rfid',
  '05': 'unattributed',
  '0a': 'self',
};

const OPERATION_SOURCE_MAP = {
  0: 'keypad',
  1: 'zigbee',
  2: 'manual',
  3: 'rfid',
  4: 'fingerprint',
};

const RAW_ACTION_CODES = {
  0: { source: 'keypad', reason: 'lock' },
  1: { source: 'keypad', reason: 'unlock' },
  2: { source: 'keypad', reason: 'unlock' },
  512: { source: 'manual', reason: 'lock' },
  513: { source: 'manual', reason: 'unlock' },
  520: { source: 'key', reason: 'lock' },
  521: { source: 'key', reason: 'unlock' },
  528: { source: 'fingerprint', reason: 'lock' },
  529: { source: 'fingerprint', reason: 'unlock' },
  768: { source: 'rfid', reason: 'lock' },
  769: { source: 'rfid', reason: 'unlock' },
  65293: { source: 'zigbee', reason: 'lock' },
  65294: { source: 'zigbee', reason: 'unlock' },
};

const SOURCE_LABELS_NO = {
  zigbee: 'Zigbee',
  keypad: 'Kodepanel',
  fingerprint: 'Fingeravtrykk',
  rfid: 'RFID',
  manual: 'Manuell',
  key: 'Nøkkel',
  self: 'Autolås',
  unattributed: 'Lås',
  unknown: 'Ukjent',
};

const SOURCE_LABELS_EN = {
  zigbee: 'Zigbee',
  keypad: 'Keypad',
  fingerprint: 'Fingerprint',
  rfid: 'RFID',
  manual: 'Manual',
  key: 'Key',
  self: 'Auto-relock',
  unattributed: 'Lock',
  unknown: 'Unknown',
};

class OnestiEventParser {
  /**
   * Decode Onesti manufacturer attribute 0x0100 (uint32):
   *   - Byte 0 (high): source octet
   *   - Byte 1: action octet (01 = lock, 02 = unlock)
   *   - Bytes 2..3 (low 16-bit): user slot ID
   *
   * @param {number} value
   * @returns {{ source: string, reason: string, userId: string } | null}
   */
  static parsePackedAction(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      return null;
    }

    const hex = (value >>> 0).toString(16).padStart(8, '0');
    const sourceOctet = hex.slice(0, 2);
    const actionOctet = hex.slice(2, 4);
    const userId = String(Number.parseInt(hex.slice(4, 8), 16));

    let reason = null;
    if (actionOctet === '01') reason = 'lock';
    else if (actionOctet === '02') reason = 'unlock';
    else return null;

    const source = PACKED_SOURCE_MAP[sourceOctet] || 'unknown';
    return { source, reason, userId };
  }

  /**
   * Decode standard ZCL DoorLock operationEventNotification payload.
   *
   * @param {object} payload
   * @returns {{ source: string, reason: string, userId: string } | null}
   */
  static parseOperationEvent(payload) {
    if (!payload || typeof payload !== 'object') return null;

    const srcRaw = payload.operationEventSource;
    const codeRaw = payload.operationEventCode;
    const userId = payload.userId !== undefined && payload.userId !== null
      ? String(payload.userId)
      : '0';

    let source = 'unknown';
    if (typeof srcRaw === 'string') {
      source = srcRaw.toLowerCase();
      if (source === 'rf') source = 'zigbee';
    } else if (typeof srcRaw === 'number') {
      source = OPERATION_SOURCE_MAP[srcRaw] || 'unknown';
    }

    let reason = null;
    if (typeof codeRaw === 'string') {
      const lower = codeRaw.toLowerCase();
      if (lower.includes('unlock')) reason = 'unlock';
      else if (lower.includes('lock')) reason = 'lock';
    } else if (typeof codeRaw === 'number') {
      // ZCL DoorLock Operation Event Codes:
      // 1=lock, 2=unlock, 8=keyLock, 9=keyUnlock, 10=autoLock, 13=manualLock, 14=manualUnlock, 15=rfidLock, 16=rfidUnlock
      if ([1, 8, 10, 11, 13, 15].includes(codeRaw)) reason = 'lock';
      else if ([2, 9, 12, 14, 16].includes(codeRaw)) reason = 'unlock';
    }

    if (!reason) return null;
    return { source, reason, userId };
  }

  /**
   * Decode Onesti raw EasyCodeTouch 2-byte action code (msg.data[3] << 8 | msg.data[4]).
   *
   * @param {number} code
   * @returns {{ source: string, reason: string, userId: string } | null}
   */
  static parseRawActionCode(code) {
    const match = RAW_ACTION_CODES[code];
    if (!match) return null;
    return { source: match.source, reason: match.reason, userId: '0' };
  }

  /**
   * Normalize Onesti battery percentage.
   * Unlike standard ZCL (0..200 in 0.5% steps), Onesti reports 0..100 directly.
   *
   * @param {number} rawValue
   * @returns {number | null}
   */
  static parseBatteryPercentage(rawValue) {
    if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) return null;
    if (rawValue === 255) return null; // ZCL invalid/unknown sentinel
    const rounded = Math.round(rawValue);
    return Math.max(0, Math.min(100, rounded));
  }

  /**
   * Format concise human-readable action string for the `last_lock_action` sensor tile.
   *
   * @param {{ source: string, reason: string, userId: string }} evt
   * @param {boolean} [isNorwegian=true]
   * @param {string} [userName='']
   * @returns {string}
   */
  static formatActionSummary(evt, isNorwegian = true, userName = '') {
    const labels = isNorwegian ? SOURCE_LABELS_NO : SOURCE_LABELS_EN;
    let srcLabel = labels[evt.source] || evt.source || labels.unknown;
    if (evt.source === 'self' && evt.reason === 'unlock') {
      srcLabel = isNorwegian ? 'Automatisk' : 'Automatic';
    }
    let verb;
    if (evt.reason === 'lock') {
      verb = isNorwegian ? 'Låst' : 'Locked';
    } else {
      verb = isNorwegian ? 'Ulåst' : 'Unlocked';
    }
    const cleanName = typeof userName === 'string' ? userName.trim() : '';
    let userPart = '';
    if (cleanName) {
      userPart = `: ${cleanName}`;
    } else if (evt.userId && evt.userId !== '0') {
      userPart = ` #${evt.userId}`;
    }
    return `${verb} (${srcLabel}${userPart})`;
  }
}

module.exports = OnestiEventParser;
