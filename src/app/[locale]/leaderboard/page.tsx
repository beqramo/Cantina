'use client';

import { useState, useMemo, useEffect } from 'react';
import { analytics } from '@/lib/firebase-client';
import { logEvent } from 'firebase/analytics';
import { getLeaderboard, LeaderboardEntry } from '@/lib/leaderboard';
import { useTranslations } from 'next-intl';
import { useTranslateData } from '@/hooks/useTranslateData';
import { DISH_CATEGORIES } from '@/lib/constants';
import { Skeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';
import { Trophy, ChevronLeft, ChevronRight, Clock } from 'lucide-react';
import { useSWRFirebase } from '@/hooks/useSWRFirebase';
import { CACHE_KEYS, CACHE_TTL } from '@/lib/cache-keys';

const PER_PAGE = 20;

// Rank badge content: medals for the global top 3, plain number otherwise.
function rankLabel(rank: number) {
  if (rank === 1) return '🥇';
  if (rank === 2) return '🥈';
  if (rank === 3) return '🥉';
  return rank;
}

// Uploads not attributed to any of the standard menu categories (e.g. dishes
// with no category yet). Surfaced as an "Other" column so every row's category
// cells sum exactly to its Total.
function otherCount(entry: LeaderboardEntry): number {
  const known = DISH_CATEGORIES.reduce(
    (sum, c) => sum + (entry.byCategory?.[c] || 0),
    0,
  );
  return Math.max(0, entry.uploadCount - known);
}

export default function LeaderboardPage() {
  const t = useTranslations();
  const { translateCategory } = useTranslateData();
  const [page, setPage] = useState(1);

  const {
    data: entries,
    isLoading,
    error,
  } = useSWRFirebase<LeaderboardEntry[]>({
    cacheKey: CACHE_KEYS.LEADERBOARD,
    fetcher: getLeaderboard,
    ttl: CACHE_TTL.VERY_LONG, // 24h — single doc, refreshed on demand
  });

  useEffect(() => {
    if (analytics) {
      logEvent(analytics, 'view_leaderboard');
    }
  }, []);

  const totalPages = Math.max(1, Math.ceil((entries?.length || 0) / PER_PAGE));
  const currentPage = Math.min(page, totalPages);

  const pageEntries = useMemo(() => {
    if (!entries) return [];
    const start = (currentPage - 1) * PER_PAGE;
    return entries.slice(start, start + PER_PAGE);
  }, [entries, currentPage]);

  // Only show the "Other" column when someone actually has uncategorized
  // uploads — computed over ALL entries so the columns stay stable across pages.
  const showOther = useMemo(
    () => (entries || []).some((e) => otherCount(e) > 0),
    [entries],
  );

  const initialSkeletons = useMemo(() => [1, 2, 3, 4, 5], []);

  return (
    <div className='min-h-screen'>
      {/* Hero Section */}
      <div className='border-b bg-muted/30'>
        <div className='container mx-auto px-4 py-8'>
          <div className='max-w-5xl mx-auto'>
            <div className='flex items-center gap-3 mb-2'>
              <div className='p-1.5 rounded-md bg-amber-500/10'>
                <Trophy className='h-4 w-4 text-amber-600 dark:text-amber-400' />
              </div>
              <h1 className='text-2xl md:text-3xl font-bold'>
                {t('Leaderboard.title')}
              </h1>
            </div>
            <p className='text-muted-foreground text-sm'>
              {t('Leaderboard.description')}
            </p>
            <p className='mt-1 flex items-center gap-1.5 text-xs text-muted-foreground'>
              <Clock className='h-3 w-3' />
              {t('Leaderboard.updatedDaily')}
            </p>
          </div>
        </div>
      </div>

      {/* Main Content */}
      <div className='container mx-auto px-4 py-6'>
        <div className='max-w-5xl mx-auto'>
          {isLoading && (
            <div className='space-y-2'>
              {initialSkeletons.map((i) => (
                <Skeleton key={i} className='h-12 w-full' />
              ))}
            </div>
          )}

          {error && (
            <div className='text-center py-8 text-destructive'>
              {t('Common.error')}
            </div>
          )}

          {!isLoading && !error && entries && entries.length > 0 && (
            <>
              <div className='overflow-x-auto rounded-lg border'>
                <table className='w-full text-sm'>
                  <thead>
                    <tr className='border-b bg-muted/40 text-xs text-muted-foreground'>
                      <th className='py-2.5 pl-3 pr-2 text-left font-medium w-10'>
                        #
                      </th>
                      <th className='py-2.5 px-2 text-left font-medium'>
                        {t('Leaderboard.contributor')}
                      </th>
                      {DISH_CATEGORIES.map((category) => (
                        <th
                          key={category}
                          className='py-2.5 px-2 text-center font-medium whitespace-nowrap'>
                          {translateCategory(category)}
                        </th>
                      ))}
                      {showOther && (
                        <th
                          title={t('Leaderboard.otherNote')}
                          className='py-2.5 px-2 text-center font-medium whitespace-nowrap'>
                          {t('Leaderboard.other')}
                          <span className='ml-0.5 cursor-help text-muted-foreground/60'>
                            *
                          </span>
                        </th>
                      )}
                      <th className='py-2.5 pl-2 pr-3 text-center font-semibold whitespace-nowrap'>
                        {t('Leaderboard.total')}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {pageEntries.map((entry, index) => {
                      const rank = (currentPage - 1) * PER_PAGE + index + 1;
                      return (
                        <tr
                          key={entry.nickname + index}
                          className='border-b last:border-0 hover:bg-muted/30'>
                          <td className='py-2.5 pl-3 pr-2 text-center font-bold'>
                            {rankLabel(rank)}
                          </td>
                          <td className='py-2.5 px-2 font-medium whitespace-nowrap'>
                            {entry.nickname}
                          </td>
                          {DISH_CATEGORIES.map((category) => {
                            const n = entry.byCategory?.[category] || 0;
                            return (
                              <td
                                key={category}
                                className='py-2.5 px-2 text-center tabular-nums'>
                                {n > 0 ? (
                                  n
                                ) : (
                                  <span className='text-muted-foreground/40'>
                                    –
                                  </span>
                                )}
                              </td>
                            );
                          })}
                          {showOther &&
                            (() => {
                              const n = otherCount(entry);
                              return (
                                <td className='py-2.5 px-2 text-center tabular-nums'>
                                  {n > 0 ? (
                                    n
                                  ) : (
                                    <span className='text-muted-foreground/40'>
                                      –
                                    </span>
                                  )}
                                </td>
                              );
                            })()}
                          <td className='py-2.5 pl-2 pr-3 text-center font-semibold tabular-nums'>
                            {entry.uploadCount}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {showOther && (
                <p className='mt-2 text-xs text-muted-foreground'>
                  * {t('Leaderboard.otherNote')}
                </p>
              )}

              {totalPages > 1 && (
                <div className='flex items-center justify-center gap-4 mt-6'>
                  <Button
                    variant='outline'
                    size='sm'
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    disabled={currentPage <= 1}>
                    <ChevronLeft className='h-4 w-4 mr-1' />
                    {t('Common.previous')}
                  </Button>
                  <span className='text-sm text-muted-foreground'>
                    {t('Common.page')} {currentPage} / {totalPages}
                  </span>
                  <Button
                    variant='outline'
                    size='sm'
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                    disabled={currentPage >= totalPages}>
                    {t('Common.next')}
                    <ChevronRight className='h-4 w-4 ml-1' />
                  </Button>
                </div>
              )}
            </>
          )}

          {!isLoading && !error && (!entries || entries.length === 0) && (
            <div className='text-center py-8 text-muted-foreground'>
              {t('Leaderboard.empty')}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
