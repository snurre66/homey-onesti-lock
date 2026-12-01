'use strict';

const { Cluster, DoorLockCluster, ZCLDataTypes } = require('zigbee-clusters');

const ONESTI_ATTRIBUTES = {
  ...DoorLockCluster.ATTRIBUTES,
  // Onesti packed action attribute: [source(8)][action(8)][userId(16)]
  lastAction: {
    id: 0x0100,
    type: ZCLDataTypes.uint32,
  },
  // Onesti last used PIN code (ASCII or BCD packed bytes)
  lastPinCode: {
    id: 0x0101,
    type: ZCLDataTypes.octstr,
  },
};

class OnestiDoorLockCluster extends DoorLockCluster {
  static get ATTRIBUTES() {
    return ONESTI_ATTRIBUTES;
  }
}

Cluster.addCluster(OnestiDoorLockCluster);

module.exports = OnestiDoorLockCluster;
