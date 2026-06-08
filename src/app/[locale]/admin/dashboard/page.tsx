'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { toast } from 'sonner';
import { DishList } from '@/components/admin/DishList';
import { Button } from '@/components/ui/button';
import { logoutAdmin } from '@/lib/auth';
import { useTranslations } from 'next-intl';
import { useLocale } from 'next-intl';
import { Calendar, Trophy } from 'lucide-react';
import { invalidateCache } from '@/hooks/useSWRFirebase';
import { CACHE_KEYS } from '@/lib/cache-keys';

export default function AdminDashboardPage() {
  const router = useRouter();
  const t = useTranslations('Navigation');
  const tMenu = useTranslations('Menu');
  const locale = useLocale();
  const [rebuilding, setRebuilding] = useState(false);

  // Helper to build locale-aware admin path
  const getAdminPath = (path: string) => {
    return locale === 'en' ? path : `/${locale}${path}`;
  };

  const handleLogout = async () => {
    await logoutAdmin();
    router.push(getAdminPath('/admin/login'));
  };

  const handleRebuildLeaderboard = async () => {
    setRebuilding(true);
    try {
      const res = await fetch('/api/admin/rebuild-leaderboard', {
        method: 'POST',
      });
      if (!res.ok) throw new Error('Rebuild failed');
      invalidateCache(CACHE_KEYS.LEADERBOARD);
      toast.success(t('rebuildLeaderboardSuccess'));
    } catch (error) {
      console.error('Error rebuilding leaderboard:', error);
      toast.error(t('rebuildLeaderboardError'));
    } finally {
      setRebuilding(false);
    }
  };

  return (
    <div className='container mx-auto px-4 py-8'>
      <div className='flex justify-between items-center mb-6'>
        <h1 className='text-3xl font-bold'>{t('dashboard')}</h1>
        <div className='flex gap-2'>
          <Button
            variant='outline'
            onClick={handleRebuildLeaderboard}
            disabled={rebuilding}>
            <Trophy className='h-4 w-4 mr-2' />
            {t('rebuildLeaderboard')}
          </Button>
          <Link href={getAdminPath('/admin/menu')}>
            <Button variant='outline'>
              <Calendar className='h-4 w-4 mr-2' />
              {tMenu('menuManagement') || 'Menu Management'}
            </Button>
          </Link>
          <Button variant='outline' onClick={handleLogout}>
            {t('logout')}
          </Button>
        </div>
      </div>
      <DishList />
    </div>
  );
}
