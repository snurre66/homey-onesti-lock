Reliable local Zigbee control and PIN management for Onesti Products AS / EasyAccess smart door locks directly in Homey.

Supported locks:
- Onesti / EasyAccess EasyFingerTouch
- Onesti / EasyAccess EasyCodeTouch (including easyCodeTouch_v1)

Key features:
- Verified locking and unlocking: Actively reads back actual lockState over Zigbee with automatic retry, rejecting Flow actions and triggering an unresponsive-lock alert if the physical lock does not confirm.
- Built-in FIFO Command Queue: Serializes auto-relock changes and lock/unlock commands with configurable spacing so sleepy Zigbee modules do not drop back-to-back writes.
- Safe restarts: Configures Zigbee attribute reporting only on initial pairing so app restarts and updates do not wedge the lock module.
- Complete device capabilities: Locked state, first-class Auto-Relock toggle, accurate 0-100% battery level, configurable low-battery alarm, and a human-readable Last Action tile.
- Atomic Flow actions: "Lock and enable auto-relock (verified)" and "Unlock and disable auto-relock (day mode)" verified past the lock's 7-second hardware timer.
- Interactive PIN Manager (App Settings) and Flow cards: Manage named user PINs (slots 3-50), protect Master/Admin slots 1-2, auto-discover active pre-existing slots as they are used on the door, assign local-only names, generate random PINs, and create reboot-safe temporary guest PINs with automatic expiration and deletion.
- Device Information in Device Settings: Displays the lock module's firmware version and hardware/Zigbee stack. Connect Modules running 4.7.98 or newer can be updated via Bluetooth using the nRF DFU mobile app (http://qr.nimly.io/zkqrvx4) within 4 minutes of reinserting the batteries.
