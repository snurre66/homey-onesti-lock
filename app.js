'use strict';

const Homey = require('homey');

// Register Onesti extended DoorLock cluster before any ZigBeeDevice initializes
require('./lib/OnestiDoorLockCluster');

class OnestiLockApp extends Homey.App {
  async onInit() {
    this.log('Onesti Door Lock app initialized');
  }
}

module.exports = OnestiLockApp;
