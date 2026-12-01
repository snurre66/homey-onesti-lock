'use strict';

/**
 * Optional Flow Migration Utility: nl.305.easyaccess -> com.snurre66.onesti-lock
 *
 * Scans your Homey's standard and advanced flows for cards/tokens referencing
 * your old Nimly (`nl.305.easyaccess`) lock device and remaps them to your newly
 * paired `com.snurre66.onesti-lock` device (creating local JSON backups first).
 *
 * Usage:
 *   node scripts/migrate-flows.js --old-id <old-device-uuid>              # Dry-run preview
 *   node scripts/migrate-flows.js --old-id <old-device-uuid> --apply      # Backup + apply
 *
 * Tip: If the old Nimly device is still present in Homey, `--old-id` is auto-detected.
 *      If you already deleted it, pass its previous Homey Device UUID via `--old-id`.
 */

const fs = require('fs');
const path = require('path');

const NEW_APP_ID = 'com.snurre66.onesti-lock';
const OLD_APP_ID = 'nl.305.easyaccess';

function loadAthomApi() {
  const candidates = [
    path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'homey', 'lib', 'AthomApi'),
    'homey/lib/AthomApi',
  ];
  for (const p of candidates) {
    try {
      return require(p);
    } catch (_) {}
  }
  throw new Error('Could not locate global Homey CLI AthomApi module (install `npm i -g homey` and run `homey login`).');
}

function parseCliArgs(argv) {
  const opts = { apply: false, oldId: null, newId: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--apply') opts.apply = true;
    else if (argv[i] === '--old-id' && argv[i + 1]) opts.oldId = argv[++i];
    else if (argv[i] === '--new-id' && argv[i + 1]) opts.newId = argv[++i];
  }
  return opts;
}

function remapCardId(card, oldUri, newUri) {
  if (!card.id || !card.id.startsWith(`${oldUri}:`)) return card;

  const bareId = card.id.slice(oldUri.length + 1);
  let nextBare = bareId;

  // Map official Nimly app card IDs to com.snurre66.onesti-lock equivalents
  if (bareId === 'auto_relock' && card.type === 'action') {
    nextBare = 'set_auto_relock';
  } else if (bareId === 'auto_relock' && card.type === 'condition') {
    nextBare = 'auto_relock_is_enabled';
  }

  return {
    ...card,
    ownerUri: newUri,
    id: `${newUri}:${nextBare}`,
  };
}

function replaceStringTokens(obj, oldUri, newUri) {
  const raw = JSON.stringify(obj);
  if (!raw.includes(oldUri)) return obj;
  return JSON.parse(raw.split(oldUri).join(newUri));
}

function migrateAdvancedFlow(flow, oldUri, newUri) {
  const nextCards = {};
  let changes = 0;

  for (const [key, card] of Object.entries(flow.cards || {})) {
    let updated = { ...card };

    if (updated.ownerUri === oldUri || (updated.id && updated.id.startsWith(`${oldUri}:`))) {
      updated = remapCardId(updated, oldUri, newUri);
      changes += 1;
    }

    // Replace capability token references (e.g. [[homey:device:<old>|locked]])
    const beforeArgs = JSON.stringify(updated.args || {});
    if (beforeArgs.includes(oldUri)) {
      updated.args = replaceStringTokens(updated.args, oldUri, newUri);
      changes += 1;
    }
    if (typeof updated.droptoken === 'string' && updated.droptoken.includes(oldUri)) {
      updated.droptoken = updated.droptoken.split(oldUri).join(newUri);
      changes += 1;
    }

    nextCards[key] = updated;
  }

  return { nextCards, changes };
}

function migrateStandardFlow(flow, oldUri, newUri) {
  const raw = JSON.stringify(flow);
  if (!raw.includes(oldUri)) return { nextFlow: flow, changes: 0 };

  const clone = JSON.parse(raw);
  let changes = 0;

  const remapEntry = (entry, type) => {
    if (!entry || !entry.id || !entry.id.startsWith(`${oldUri}:`)) return entry;
    const bare = entry.id.slice(oldUri.length + 1);
    let nextBare = bare;
    if (bare === 'auto_relock' && type === 'action') nextBare = 'set_auto_relock';
    if (bare === 'auto_relock' && type === 'condition') nextBare = 'auto_relock_is_enabled';
    changes += 1;
    return { ...entry, id: `${newUri}:${nextBare}` };
  };

  if (clone.trigger) clone.trigger = remapEntry(clone.trigger, 'trigger');
  if (Array.isArray(clone.conditions)) {
    clone.conditions = clone.conditions.map((c) => remapEntry(c, 'condition'));
  }
  if (Array.isArray(clone.actions)) {
    clone.actions = clone.actions.map((a) => remapEntry(a, 'action'));
  }

  return { nextFlow: replaceStringTokens(clone, oldUri, newUri), changes };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const AthomApi = loadAthomApi();
  const api = new AthomApi();
  const homey = await api.getActiveHomey();

  const devices = Object.values(await homey.devices.getDevices());

  let oldId = opts.oldId;
  if (!oldId) {
    const oldDev = devices.find((d) => (d.driverId || '').includes(OLD_APP_ID));
    if (!oldDev) {
      throw new Error(
        `No existing ${OLD_APP_ID} device found to auto-detect. Pass your previous lock's Device UUID via --old-id <uuid>.`,
      );
    }
    oldId = oldDev.id;
  }

  let newId = opts.newId;
  if (!newId) {
    const newDev = devices.find((d) => (d.driverId || '').includes(NEW_APP_ID));
    if (!newDev) {
      throw new Error(
        `No paired device found for ${NEW_APP_ID}. Pair your lock to Onesti Door Lock first, or pass --new-id <uuid>.`,
      );
    }
    newId = newDev.id;
  }

  const oldUri = `homey:device:${oldId}`;
  const newUri = `homey:device:${newId}`;

  console.log(`Mode: ${opts.apply ? 'APPLY' : 'DRY-RUN (preview only)'}`);
  console.log(`Old lock URI: ${oldUri}`);
  console.log(`New lock URI: ${newUri}\n`);

  const [stdFlows, advFlows, triggers, conditions, actions] = await Promise.all([
    homey.flow.getFlows(),
    homey.flow.getAdvancedFlows(),
    homey.flow.getFlowCardTriggers(),
    homey.flow.getFlowCardConditions(),
    homey.flow.getFlowCardActions(),
  ]);

  const validByType = {
    trigger: new Set(Object.values(triggers).map((c) => c.id)),
    condition: new Set(Object.values(conditions).map((c) => c.id)),
    action: new Set(Object.values(actions).map((c) => c.id)),
  };

  const backupDir = path.join(__dirname, '..', 'backups', new Date().toISOString().replace(/[:.]/g, '-'));
  if (opts.apply) {
    fs.mkdirSync(backupDir, { recursive: true });
    console.log(`Saving flow backups to: ${backupDir}\n`);
  }

  let totalMatched = 0;

  // Advanced Flows
  for (const af of Object.values(advFlows)) {
    const { nextCards, changes } = migrateAdvancedFlow(af, oldUri, newUri);
    if (changes === 0) continue;
    totalMatched += 1;

    const unresolved = [];
    for (const [k, c] of Object.entries(nextCards)) {
      if (validByType[c.type] && !validByType[c.type].has(c.id)) {
        unresolved.push(`${k}: ${c.type} ${c.id}`);
      }
    }

    console.log(`[Advanced Flow] ${af.name} (${af.id}): ${changes} card/token updates, ${unresolved.length} unresolved`);
    if (unresolved.length > 0) {
      console.error('  ABORTING this flow due to unresolved cards:', unresolved);
      process.exitCode = 1;
      continue;
    }

    if (opts.apply) {
      fs.writeFileSync(path.join(backupDir, `adv_${af.id}.json`), JSON.stringify(af, null, 2));
      await homey.flow.updateAdvancedFlow({
        id: af.id,
        advancedflow: {
          name: af.name,
          enabled: af.enabled,
          folder: af.folder,
          cards: nextCards,
        },
      });
      console.log('  -> Updated successfully!');
    }
  }

  // Standard Flows
  for (const sf of Object.values(stdFlows)) {
    const { nextFlow, changes } = migrateStandardFlow(sf, oldUri, newUri);
    if (changes === 0) continue;
    totalMatched += 1;

    console.log(`[Standard Flow] ${sf.name} (${sf.id}): ${changes} updates`);
    if (opts.apply) {
      fs.writeFileSync(path.join(backupDir, `std_${sf.id}.json`), JSON.stringify(sf, null, 2));
      await homey.flow.updateFlow({
        id: sf.id,
        flow: {
          name: nextFlow.name,
          enabled: nextFlow.enabled,
          folder: nextFlow.folder,
          trigger: nextFlow.trigger,
          conditions: nextFlow.conditions,
          actions: nextFlow.actions,
        },
      });
      console.log('  -> Updated successfully!');
    }
  }

  if (totalMatched === 0) {
    console.log('No flows matched the specified old lock UUID.');
  } else if (!opts.apply) {
    console.log('\nDry-run complete. Re-run with --apply to write changes to Homey.');
  }
}

main()
  .then(() => process.exit(process.exitCode || 0))
  .catch((err) => {
    console.error('Migration error:', err.message || err);
    process.exit(1);
  });
