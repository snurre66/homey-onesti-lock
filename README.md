# Onesti Door Lock (`com.snurre66.onesti-lock`)

Homey SDK v3 Zigbee app for **Onesti Products AS** smart door locks (**EasyFingerTouch** / **EasyCodeTouch**).

## Why This App vs. the Official Nimly App (`nl.305.easyaccess`)

This app was built specifically to fix real-world Zigbee reliability issues encountered with `EasyFingerTouch` on Homey Pro when using the official closed-source Nimly app (`nl.305.easyaccess`):

| Area | Official Nimly App (`nl.305.easyaccess`) | Onesti Door Lock (`com.snurre66.onesti-lock`) |
| :--- | :--- | :--- |
| **Lock Confirmation** | Updates `locked = true` optimistically on command send; if the physical lock fails or ignores `lockDoor`, Homey only discovers it up to 60s later on the next poll. | **Actively reads back `lockState` (`0x0000`)** after locking/unlocking with automatic `1×` retry. Rejects the Flow card with a real error and fires `lock_unresponsive` if unconfirmed. |
| **App Restarts & Updates** | Re-initializes Zigbee bindings/reporting on restarts/updates, which can leave the sleepy Onesti Zigbee module wedged until a physical battery pull. | **Safe `onNodeInit`:** Runs `configureAttributeReporting` only on initial pairing (`isFirstInit()`), keeping the sleepy `EndDevice` stable across app restarts. |
| **Auto-Relock + Lock/Unlock Timing** | Back-to-back `auto_relock` and `lock`/`unlock` calls frequently collide on the sleepy module, causing `auto_relock = false` to be dropped and the door to re-lock 7s later. | **Built-in FIFO `CommandQueue`** with configurable spacing (default `6s`) so Zigbee writes never collide, plus **atomic Day Mode & Night Lock** Flow actions that verify past the 7s timer. |
| **Capabilities & Visibility** | `auto_relock` is hidden inside device settings; no `alarm_battery` capability; no human-readable last-action tile. | First-class **`auto_relock`** toggle capability, **`alarm_battery`** (configurable threshold), **`last_lock_action`** tile (decoded from Onesti `0x0100`), and accurate `0–100` battery scaling. |
| **PIN Management** | Basic Flow cards (`set_pin` / `delete_pin`) only; no built-in UI, no slot names, no temporary guest PIN expiry, and no admin-slot safeguard on `set_pin`. | **Interactive App Settings PIN Manager UI** (`settings/index.html`) + Flow cards: named user slots (shown in `Last action` & `lock_event`), auto-discovery of active slots on use + local-only naming for pre-existing codes (`1–50`), masked PINs with *"Show"* toggle, 1-click random PIN generator, Master/Admin slot `1–2` protection, and **reboot-safe temporary guest PINs** with automatic deletion (`pin_expired`). |
| **Source Code & Control** | Closed-source proprietary app; automatic store updates can change behavior unexpectedly. | **100% open-source (MIT)** with automated unit tests (`node --test`), full control over updates, and transparent ZCL handling. |

## Key Reliability Features
- **Safe `onNodeInit`:** Runs `configureAttributeReporting` only on initial pairing (`isFirstInit()`), avoiding aggressive re-binding on app restarts/updates that can hang sleepy Onesti Zigbee modules.
- **Serialized `CommandQueue`:** FIFO mutex queue with configurable inter-command spacing (`command_spacing_seconds`, default `6s`) between `auto_relock` writes and `lock`/`unlock` commands.
- **Verified Locking & Day Mode:** Reads back actual `lockState` (`0x0000`) after lock/unlock with `1×` internal retry. Rejects Flow cards with an error and triggers `lock_unresponsive` if the physical lock does not confirm the target state.
- **Complete Capabilities:** `locked`, `auto_relock`, `measure_battery` (with Onesti `0–100` scaling), `alarm_battery`, and `last_lock_action`.
- **Atomic Flow Actions:**
  - *Lock and enable auto-relock (verified)*
  - *Unlock and disable auto-relock (day mode)*
- **PIN Code & User Management (App Settings UI + Flow Cards):**
  - Interactive PIN manager in **Settings → Apps → Onesti Door Lock → Configure App** (`settings/index.html`): view/add/edit/delete user slots, masked PINs with *"Show"* toggle, 1-click random PIN generator, local-only user naming for pre-existing keypad/fingerprint slots (1–50), and friendly user names shown in `Last action` and `lock_event` (`userName` token).
  - **Auto-discovery of active slots:** Because EasyFingerTouch firmware does not allow reading existing PINs over Zigbee (`getPINCode`), active slots are automatically discovered and added to the list as they are used on the door.
  - **Master/Admin slot protection:** Slots `1–2` are protected by default for Zigbee writes/deletes (user slots `3–50` in Flow cards, explicit opt-in checkbox required in UI for `1–2`).
  - **Temporary guest PINs:** Optional expiry time (hours or date/time) with reboot-safe automatic `clearPINCode` deletion and `pin_expired` trigger.

## Firmware Version & Updates
- Your lock's **Firmware version** (`swBuildId` or `App v<N> (YYYY-MM-DD)`) and **Hardware / Zigbee stack** are read once from Zigbee's Basic cluster (`0x0000`) and displayed under **Device Settings → Device Information**.
- Nimly/Onesti Connect Modules are updated over **Bluetooth (BLE)** rather than Zigbee: modules running **`4.7.98` or newer** can be updated with the **nRF DFU** mobile app (`http://qr.nimly.io/zkqrvx4`) within 4 minutes of reinserting the batteries. Older modules (such as `App v1` / pre-`4.7.98`) cannot be updated via nRF DFU — contact Nimly/EasyAccess support if needed.

## Development Commands

```powershell
npm test
npm run lint
homey app build
homey app validate --level publish
homey app install
```

## Optional: Migrating Existing Flows from `nl.305.easyaccess`

If you are switching an already-paired lock from the official Nimly (`nl.305.easyaccess`) app, you can either reconnect your flows manually in the Homey app or use the generic helper script [`scripts/migrate-flows.js`](scripts/migrate-flows.js). It scans **your** Homey's Standard and Advanced Flows for cards/tokens referencing your previous lock device ID and remaps them to your newly paired device (creating local backups in `backups/` first).

1. Note your old lock's Device UUID from [Homey Developer Tools](https://tools.developer.homey.app/tools/devices) before deleting it.
2. Install this app with `homey app install` (never use `--clean`), temporarily disable the official Nimly app, remove the old lock device, and pair your lock to **Onesti Door Lock**.
3. Preview the exact flow updates on your Homey (dry-run, makes no changes):
   ```powershell
   node scripts/migrate-flows.js --old-id <your-old-device-uuid>
   ```
4. Apply the migration (backs up all modified flows to `backups/` and validates every card against Homey's registry before saving):
   ```powershell
   node scripts/migrate-flows.js --old-id <your-old-device-uuid> --apply
   ```

*(Note: Requires `homey` CLI installed globally and authenticated via `homey login`. Any flow cards referencing app-level restarts or PIN management are not automatically rewritten and should be reviewed manually.)*
