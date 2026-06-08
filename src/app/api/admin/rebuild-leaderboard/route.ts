import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'crypto';
import { verifyAuthToken } from '@/lib/auth-server';
import { adminDb } from '@/lib/firebase-admin';
import * as admin from 'firebase-admin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Local copy of the nickname normalizer (server side, no client-SDK import).
// Mirrors `nicknameKey` in src/lib/leaderboard.ts — keep the two in sync.
function nicknameKey(raw: string): string {
  const base = raw
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '') // strip diacritics (accents)
    .replace(/\s+/g, ' ')
    .trim();
  if (!base) return '';
  return /^__.*__$/.test(base) ? `u_${base}` : base;
}

function isValidCronSecret(authHeader: string | null): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret || !authHeader) return false;
  const expected = `Bearer ${secret}`;
  const a = Buffer.from(authHeader);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Recompute the entire `stats/leaderboard` counts map from scratch by scanning
 * approved dishes once. Used as the one-time backfill (it credits the legacy
 * `imageProviderNickname`), the daily Vercel-cron reconciliation, and the manual
 * "Rebuild" admin action. Day-to-day counts are also maintained live by the
 * approve/delete writes; this is the authoritative self-healing recompute.
 */
async function runRebuild() {
  const snapshot = await adminDb
    .collection('dishes')
    .where('status', '==', 'approved')
    .get();

  const counts: Record<
    string,
    { nickname: string; uploadCount: number; byCategory: Record<string, number> }
  > = {};

  for (const docSnap of snapshot.docs) {
    const data = docSnap.data();
    const images: string[] =
      data.images || (data.imageUrl ? [data.imageUrl] : []);
    if (images.length === 0) continue;
    const category: string | undefined = data.category || undefined;

    // Replicate the read-side legacy merge: credit `imageProviderNickname`
    // to the primary image when the per-URL map has no entry for it.
    const storedNicknames: Record<string, string> = data.imageNicknames || {};
    const merged: Record<string, string> = { ...storedNicknames };
    const primary = images[0] || data.imageUrl;
    if (primary && data.imageProviderNickname && !merged[primary]) {
      merged[primary] = data.imageProviderNickname;
    }

    for (const url of images) {
      const nick = merged[url];
      if (!nick || !nick.trim()) continue;
      const key = nicknameKey(nick);
      if (!key) continue;
      if (!counts[key]) {
        counts[key] = { nickname: nick.trim(), uploadCount: 0, byCategory: {} };
      }
      counts[key].uploadCount += 1;
      counts[key].nickname = nick.trim(); // latest casing wins for display
      if (category) {
        counts[key].byCategory[category] =
          (counts[key].byCategory[category] || 0) + 1;
      }
    }
  }

  await adminDb
    .collection('stats')
    .doc('leaderboard')
    .set({
      counts,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

  return {
    ok: true,
    contributors: Object.keys(counts).length,
    totalUploads: Object.values(counts).reduce(
      (sum, e) => sum + e.uploadCount,
      0,
    ),
  };
}

/**
 * POST /api/admin/rebuild-leaderboard — manual admin "Rebuild" button.
 * Auth: admin session cookie (verifyAuthToken) OR `Bearer ${CRON_SECRET}`.
 */
export async function POST(request: NextRequest) {
  try {
    const authHeader = request.headers.get('authorization');
    const userId = await verifyAuthToken();
    if (!userId && !isValidCronSecret(authHeader)) {
      return NextResponse.json(
        { error: 'Unauthorized. Please log in.' },
        { status: 401 },
      );
    }
    return NextResponse.json(await runRebuild());
  } catch (error) {
    console.error('[Rebuild Leaderboard] Error:', error);
    return NextResponse.json(
      { error: 'Failed to rebuild leaderboard.' },
      { status: 500 },
    );
  }
}

/**
 * GET /api/admin/rebuild-leaderboard — daily Vercel cron entry point.
 * Vercel invokes crons with a GET and (when CRON_SECRET is set) an
 * `Authorization: Bearer ${CRON_SECRET}` header. Secret-only auth here.
 */
export async function GET(request: NextRequest) {
  try {
    const authHeader = request.headers.get('authorization');
    if (!isValidCronSecret(authHeader)) {
      return NextResponse.json({ error: 'Unauthorized.' }, { status: 401 });
    }
    return NextResponse.json(await runRebuild());
  } catch (error) {
    console.error('[Rebuild Leaderboard] Cron error:', error);
    return NextResponse.json(
      { error: 'Failed to rebuild leaderboard.' },
      { status: 500 },
    );
  }
}
