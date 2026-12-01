# Onesti Door Lock (`com.snurre66.onesti-lock`)

Homey SDK v3 Zigbee app for **Onesti Products AS** smart door locks (**EasyFingerTouch** / **EasyCodeTouch**).

## Key Reliability Features
- **Safe `onNodeInit`:** Runs `configureAttributeReporting` only on initial pairing (`isFirstInit()`), avoiding aggressive re-binding on app restarts/updates that can hang sleepy Onesti Zigbee modules.
- **Serialized `CommandQueue`:** FIFO mutex queue with configurable inter-command spacing (`command_spacing_seconds`, default `6s`) between `auto_relock` writes and `lock`/`unlock` commands.
- **Verified Locking & Day Mode:** Reads back actual `lockState` (`0x0000`) after lock/unlock with `1×` internal retry. Rejects Flow cards with an error and triggers `lock_unresponsive` if the physical lock does not confirm the target state.
- **Complete Capabilities:** `locked`, `auto_relock`, `measure_battery` (with Onesti `0–100` scaling), `alarm_battery`, and `last_lock_action`.
- **Atomic Flow Actions:**
  - *Lock and enable auto-relock (verified)*
  - *Unlock and disable auto-relock (day mode)*

## Development Commands

```powershell
npm test
npm run lint
homey app build
homey app validate --level publish
homey app install
```

## Migrating Existing Flows After Re-Pairing

1. Install this app with `homey app install` (never use `--clean`).
2. Temporarily disable the official Nimly app in Homey so Homey pairs the lock to **Onesti Door Lock**.
3. Remove the old lock device and pair your EasyFingerTouch/EasyCodeTouch.
4. Preview flow updates:
   ```powershell
   node scripts/migrate-flows.js
   ```
5. Apply flow migration (automatically saves backups to `backups/`):
   ```powershell
   node scripts/migrate-flows.js --apply
   ```
