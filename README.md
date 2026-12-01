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
