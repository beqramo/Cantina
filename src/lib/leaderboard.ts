/**
 * Top-uploaders leaderboard helpers (client side).
 *
 * Counts live in a single document `stats/leaderboard`:
 *
 *   { updatedAt, counts: { [nicknameKey]: { nickname, uploadCount } } }
 *
 * This keeps the read cost to ONE document read for the whole (paginated)
 * leaderboard, and the write cost to a single nested-field `increment` per
 * approval — no collection scans. Counts are kept current by
 * `approvePendingDishImage` / `deleteApprovedDishImage` in `firestore.ts`, and
 * can be rebuilt from scratch via `/api/admin/rebuild-leaderboard`.
 */

import { doc, getDoc } from 'firebase/firestore';
import { db } from '@/lib/firebase-client';

export const LEADERBOARD_COLLECTION = 'stats';
export const LEADERBOARD_DOC_ID = 'leaderboard';

export interface LeaderboardEntry {
  nickname: string;
  uploadCount: number;
  /** Per dish-category upload counts, keyed by the raw DishCategory string. */
  byCategory?: Record<string, number>;
}

/**
 * Normalize a raw nickname into a stable grouping key so that "João", "joão"
 * and " joao " all collapse into a single leaderboard row. Mirrors the
 * `normalizeSearchTerm` logic used elsewhere (trim + lowercase + strip accents),
 * plus guards against Firestore's reserved `__*__` field-name pattern since the
 * key is used as a map key in the document.
 */
export function nicknameKey(raw: string): string {
  const base = raw
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '') // strip diacritics (accents)
    .replace(/\s+/g, ' ')
    .trim();
  if (!base) return '';
  // Firestore disallows field names matching /^__.*__$/ — dodge it.
  return /^__.*__$/.test(base) ? `u_${base}` : base;
}

/**
 * Read the single leaderboard document (1 read) and return entries sorted by
 * upload count descending. Drops empty/zeroed rows. Pagination is done
 * client-side over this array, so every page costs the same single read.
 */
export async function getLeaderboard(): Promise<LeaderboardEntry[]> {
  if (!db) return [];

  try {
    const snap = await getDoc(
      doc(db, LEADERBOARD_COLLECTION, LEADERBOARD_DOC_ID),
    );
    if (!snap.exists()) return [];

    const counts = (snap.data().counts || {}) as Record<
      string,
      {
        nickname?: string;
        uploadCount?: number;
        byCategory?: Record<string, number>;
      }
    >;

    return Object.values(counts)
      .filter(
        (e) =>
          !!e &&
          typeof e.uploadCount === 'number' &&
          e.uploadCount > 0 &&
          typeof e.nickname === 'string' &&
          e.nickname.trim().length > 0,
      )
      .map((e) => {
        // Keep only positive per-category counts (decrements can leave 0/negatives).
        const byCategory: Record<string, number> = {};
        if (e.byCategory) {
          for (const [cat, n] of Object.entries(e.byCategory)) {
            if (typeof n === 'number' && n > 0) byCategory[cat] = n;
          }
        }
        return {
          nickname: e.nickname as string,
          uploadCount: e.uploadCount as number,
          byCategory,
        };
      })
      .sort(
        (a, b) =>
          b.uploadCount - a.uploadCount || a.nickname.localeCompare(b.nickname),
      );
  } catch (error) {
    // Degrade gracefully (e.g. before the `stats` rule is deployed or the doc
    // is seeded) — show an empty leaderboard rather than throwing into SWR.
    console.warn('Error reading leaderboard (returning empty):', error);
    return [];
  }
}
