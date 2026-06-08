/**
 * Migrate legacy image-uploader nicknames into the array/map structure.
 *
 * Older dishes stored the uploader's nickname as a flat string property
 * `imageProviderNickname` instead of in the per-image `imageNicknames` map
 * (keyed by image URL). This script normalizes them:
 *   - ensures `images: string[]` exists (from the flat `imageUrl`), and
 *   - copies `imageProviderNickname` into `imageNicknames[primaryImageUrl]`.
 *
 * It is ECONOMICAL on both ends:
 *   - Reads ONLY the dishes that actually have the legacy property, via a
 *     single-field inequality query (`imageProviderNickname != null`). Docs
 *     where the field is absent or null are never fetched.
 *   - Writes ONLY the docs that still need a change, in batches.
 *
 * The legacy `imageProviderNickname` field is kept (non-destructive); this only
 * adds the map/array form. Idempotent — safe to re-run.
 *
 * Usage:
 *   # Preview (no writes):
 *   npx ts-node --project tsconfig.scripts.json scripts/migrate-image-nicknames.ts
 *   # Apply:
 *   npx ts-node --project tsconfig.scripts.json scripts/migrate-image-nicknames.ts --apply
 *   # or: npm run migrate-image-nicknames -- --apply
 *
 * Required env (loaded from .env.local):
 *   NEXT_PUBLIC_FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY
 */

import * as admin from 'firebase-admin';
import * as path from 'path';
import * as dotenv from 'dotenv';

dotenv.config({ path: path.join(__dirname, '..', '.env.local') });

function initializeFirebaseAdmin() {
  if (admin.apps.length > 0) {
    return admin.app();
  }

  const projectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n');

  if (!projectId || !clientEmail || !privateKey) {
    console.error('Missing required environment variables:');
    if (!projectId) console.error('  - NEXT_PUBLIC_FIREBASE_PROJECT_ID');
    if (!clientEmail) console.error('  - FIREBASE_CLIENT_EMAIL');
    if (!privateKey) console.error('  - FIREBASE_PRIVATE_KEY');
    process.exit(1);
  }

  console.log(`Initializing Firebase Admin for project: ${projectId}`);
  return admin.initializeApp({
    credential: admin.credential.cert({ projectId, clientEmail, privateKey }),
  });
}

const MAX_OPS_PER_BATCH = 400; // safely under Firestore's 500-op limit

async function migrate() {
  const apply = process.argv.includes('--apply');

  console.log('='.repeat(60));
  console.log('Migrate legacy imageProviderNickname -> imageNicknames map');
  console.log('='.repeat(60));
  console.log(
    apply
      ? 'MODE: APPLY — changes WILL be written.'
      : 'MODE: DRY RUN — no changes written. Re-run with --apply to migrate.',
  );
  console.log('');

  const app = initializeFirebaseAdmin();
  const db = admin.firestore(app);

  // Economical read: only dishes that actually carry the legacy property.
  // A single-field inequality is auto-indexed and excludes docs where the
  // field is missing or null.
  const snapshot = await db
    .collection('dishes')
    .where('imageProviderNickname', '!=', null)
    .get();

  console.log(`Candidate dishes (have imageProviderNickname): ${snapshot.size}`);
  console.log('-'.repeat(60));

  const stats = { scanned: snapshot.size, migrated: 0, skipped: 0, errors: 0 };

  let batch = db.batch();
  let opsInBatch = 0;

  for (const docSnap of snapshot.docs) {
    try {
      const data = docSnap.data();
      const name: string = data.name || '(unnamed)';

      const legacyNickname: string | undefined =
        (data.imageProviderNickname || '').trim() || undefined;
      const existingImages: string[] = Array.isArray(data.images)
        ? data.images
        : [];
      const primaryUrl: string | undefined =
        existingImages[0] || data.imageUrl || undefined;

      const updates: Record<string, unknown> = {};

      // 1) Materialize the `images` array from the flat `imageUrl`.
      if (existingImages.length === 0 && data.imageUrl) {
        updates.images = [data.imageUrl];
      }

      // 2) Put the legacy nickname into the per-URL map, unless already present.
      if (legacyNickname && primaryUrl) {
        const existingNicknames: Record<string, string> =
          data.imageNicknames || {};
        if (!existingNicknames[primaryUrl]) {
          updates.imageNicknames = {
            ...existingNicknames,
            [primaryUrl]: legacyNickname,
          };
        }
      }

      if (Object.keys(updates).length === 0) {
        stats.skipped++;
        continue;
      }

      console.log(
        `MIGRATE ${docSnap.id} "${name}" → [${Object.keys(updates).join(', ')}]` +
          (legacyNickname ? ` nickname="${legacyNickname}"` : ''),
      );
      stats.migrated++;

      if (apply) {
        batch.update(docSnap.ref, updates);
        opsInBatch++;
        if (opsInBatch >= MAX_OPS_PER_BATCH) {
          await batch.commit();
          batch = db.batch();
          opsInBatch = 0;
        }
      }
    } catch (error) {
      console.error(
        `ERROR ${docSnap.id}: ${
          error instanceof Error ? error.message : error
        }`,
      );
      stats.errors++;
    }
  }

  if (apply && opsInBatch > 0) {
    await batch.commit();
  }

  console.log('-'.repeat(60));
  console.log('Summary:');
  console.log(`  Scanned (candidates): ${stats.scanned}`);
  console.log(`  ${apply ? 'Migrated' : 'Would migrate'}: ${stats.migrated}`);
  console.log(`  Already up to date:   ${stats.skipped}`);
  console.log(`  Errors:               ${stats.errors}`);
  if (!apply && stats.migrated > 0) {
    console.log('');
    console.log('Re-run with --apply to write these changes.');
  }

  process.exit(stats.errors > 0 ? 1 : 0);
}

migrate().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
