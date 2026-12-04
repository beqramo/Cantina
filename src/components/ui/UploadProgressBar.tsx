'use client';

import { useTranslations } from 'next-intl';
import { Check, Loader2 } from 'lucide-react';
import type { UploadProgress } from '@/lib/storage';
import { cn } from '@/lib/utils';

/**
 * Stage-aware upload progress: "Preparing photo → Uploading → Optimizing &
 * saving → Done", with a real percentage during the network upload.
 */
export function UploadProgressBar({
  progress,
  className,
}: {
  progress: UploadProgress | null;
  className?: string;
}) {
  const t = useTranslations('Upload');
  if (!progress) return null;

  const percent = Math.max(0, Math.min(100, Math.round(progress.percent)));
  const done = progress.stage === 'done';

  return (
    <div
      className={cn('space-y-2 rounded-md border bg-muted/40 p-3', className)}
      role='status'
      aria-live='polite'>
      <div className='flex items-center justify-between text-sm'>
        <span className='flex items-center gap-2 font-medium'>
          {done ? (
            <Check className='h-4 w-4 text-green-600' />
          ) : (
            <Loader2 className='h-4 w-4 animate-spin' />
          )}
          {t(progress.stage)}
        </span>
        <span className='tabular-nums text-muted-foreground'>{percent}%</span>
      </div>
      <div
        className='h-2.5 w-full overflow-hidden rounded-full bg-muted'
        role='progressbar'
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}>
        <div
          className={cn(
            'relative h-full rounded-full transition-[width] duration-300 ease-out',
            done ? 'bg-green-600' : 'bg-primary',
          )}
          style={{ width: `${percent}%` }}>
          {!done && (
            <div className='absolute inset-0 animate-pulse bg-white/20' />
          )}
        </div>
      </div>
      {!done && (
        <p className='text-xs text-muted-foreground'>{t('keepOpen')}</p>
      )}
    </div>
  );
}
