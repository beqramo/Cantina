'use client';

import { useState, useEffect, useCallback } from 'react';
import { Button } from '@/components/ui/button';
import { STORAGE_KEYS } from '@/lib/constants';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { uploadImage, UploadProgress } from '@/lib/storage';
import { UploadProgressBar } from '@/components/ui/UploadProgressBar';
import { Menu, MealType, DishCategory } from '@/types';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { useTranslations } from 'next-intl';
import { Turnstile } from '@/components/ui/Turnstile';
import { analytics } from '@/lib/firebase-client';
import { logEvent } from 'firebase/analytics';

interface MenuImageUploadProps {
  menu: Menu;
  mealType: MealType;
  category: DishCategory;
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
}

export function MenuImageUpload({
  menu,
  mealType,
  category,
  isOpen,
  onClose,
  onSuccess,
}: MenuImageUploadProps) {
  const t = useTranslations('Menu');
  const tCommon = useTranslations('Common');
  const tUpload = useTranslations('Upload');
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imagePreview, setImagePreview] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nickname, setNickname] = useState<string>('');
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [turnstileResetKey, setTurnstileResetKey] = useState(0);
  const [progress, setProgress] = useState<UploadProgress | null>(null);

  // Load saved nickname
  useEffect(() => {
    if (typeof window !== 'undefined') {
      const savedNickname = localStorage.getItem(STORAGE_KEYS.NICKNAME);
      if (savedNickname) {
        setNickname(savedNickname);
      }
    }
  }, []);

  // Turnstile callbacks
  const handleTurnstileVerify = useCallback((token: string) => {
    setTurnstileToken(token);
  }, []);

  const handleTurnstileError = useCallback(() => {
    setTurnstileToken(null);
    setError('Security verification failed. Please try again.');
  }, []);

  const handleImageChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      // Validate file type
      const allowedTypes = [
        'image/jpeg',
        'image/jpg',
        'image/png',
        'image/webp',
        'image/heic',
        'image/heif',
      ];
      const fileName = file.name.toLowerCase();
      const fileType = file.type.toLowerCase();

      const isValidType =
        allowedTypes.includes(fileType) ||
        fileName.endsWith('.heic') ||
        fileName.endsWith('.heif');

      if (!isValidType) {
        setError(
          t('invalidImageType') ||
            'Invalid image type. Please upload a JPEG, PNG, WebP, or HEIC image.',
        );
        e.target.value = '';
        return;
      }

      // Validate file size (max 10MB before compression)
      const MAX_SIZE = 10 * 1024 * 1024; // 10MB
      if (file.size > MAX_SIZE) {
        setError(
          t('imageTooLarge') ||
            'Image file is too large. Please use an image smaller than 10MB.',
        );
        e.target.value = '';
        return;
      }

      setError(null);
      setImageFile(file);
      const reader = new FileReader();
      reader.onloadend = () => {
        setImagePreview(reader.result as string);
      };
      reader.readAsDataURL(file);
    }
  };

  const handleSubmit = async () => {
    if (!imageFile) {
      setError(t('pleaseSelectImage') || 'Please select an image');
      return;
    }

    setLoading(true);
    setError(null);
    setProgress({ stage: 'preparing', percent: 0 });

    if (analytics) {
      logEvent(analytics, 'upload_image_start', {
        item_category: category,
        meal_type: mealType,
      });
    }

    try {
      // Determine a friendly name for notifications (menu item name if available)
      const dishNameForNotification =
        menu?.[mealType]?.[category]?.dishName || `${category} (${mealType})`;

      // The server stores the image, queues it on the menu item for admin
      // review and only then emails the admin.
      const imageUrl = await uploadImage(imageFile, {
        turnstileToken: turnstileToken || undefined,
        nickname: nickname.trim(),
        target: { type: 'menu', menuId: menu.id, mealType, category },
        onProgress: setProgress,
      });

      // Save nickname to localStorage if provided
      if (nickname.trim()) {
        localStorage.setItem(STORAGE_KEYS.NICKNAME, nickname.trim());
      }

      // Save to pending approvals so we can notify later when approved
      const dishId = menu?.[mealType]?.[category]?.dishId;
      if (dishId) {
        try {
          const { addPendingApproval } =
            await import('@/lib/pending-approvals');
          addPendingApproval({
            id: dishId,
            type: 'image',
            name: dishNameForNotification,
            imageUrl,
            createdAt: Date.now(),
            nickname: nickname.trim() || undefined,
          });
        } catch (e) {
          console.error('Failed to save pending approval for menu image', e);
        }
      }

      if (analytics) {
        logEvent(analytics, 'upload_image_success', {
          item_category: category,
          meal_type: mealType,
        });
      }

      // Reset form
      // Let the user see "Done!" for a beat before the dialog closes.
      await new Promise((r) => setTimeout(r, 600));
      setImageFile(null);
      setImagePreview(null);
      setProgress(null);
      onSuccess();
      onClose();
    } catch (err) {
      const errorMessage =
        err instanceof Error ? err.message : tCommon('error');
      setError(errorMessage);
      setProgress(null);

      if (analytics) {
        logEvent(analytics, 'upload_image_error', {
          item_category: category,
          meal_type: mealType,
          error_message: errorMessage,
        });
      }
    } finally {
      setLoading(false);
      // Turnstile tokens are single-use: get a fresh one for any retry.
      setTurnstileToken(null);
      setTurnstileResetKey((k) => k + 1);
    }
  };

  const handleClose = () => {
    if (!loading) {
      setImageFile(null);
      setImagePreview(null);
      setError(null);
      onClose();
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={handleClose}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t('uploadImage') || 'Upload Image'} - {category}
          </DialogTitle>
          <DialogDescription>
            {t('uploadImageDescription') ||
              'Upload an image for this menu item. The image will be reviewed before being approved.'}
          </DialogDescription>
        </DialogHeader>

        {error && (
          <Alert variant='destructive'>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <div className='space-y-4'>
          <div>
            <label className='text-sm font-medium mb-2 block'>
              {t('selectImage') || 'Select Image'}
            </label>
            <Input
              type='file'
              accept='image/jpeg,image/jpg,image/png,image/webp,image/heic,image/heif,.heic,.heif'
              onChange={handleImageChange}
              className='cursor-pointer'
              disabled={loading}
            />
            <p className='text-xs text-muted-foreground mt-1'>
              {t('imageCompressionNotice') ||
                'Images will be automatically compressed to reduce size (max 10MB before compression).'}
            </p>
          </div>

          <div>
            <label className='text-sm font-medium mb-2 block'>
              {t('nickname') || 'Nickname'} ({t('optional') || 'Optional'})
            </label>
            <Input
              type='text'
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              placeholder={t('nicknamePlaceholder') || 'Your nickname'}
              disabled={loading}
            />
            <p className='text-xs text-muted-foreground mt-1'>
              {t('nicknameDescription') ||
                'If provided, your nickname will be shown when the image is approved.'}
            </p>
          </div>

          {imagePreview && (
            <div className='mt-2 border rounded-md p-2 bg-muted/30 flex justify-center'>
              <img
                src={imagePreview}
                alt='Preview'
                className='max-h-48 w-auto object-contain rounded-md'
              />
            </div>
          )}

          {/* Turnstile CAPTCHA - only shown when configured */}
          <Turnstile
            onVerify={handleTurnstileVerify}
            onError={handleTurnstileError}
            onExpire={handleTurnstileError}
            theme='auto'
            resetKey={turnstileResetKey}
          />

          <UploadProgressBar progress={progress} />

          <div className='flex gap-2 justify-end'>
            <Button
              type='button'
              variant='outline'
              onClick={handleClose}
              disabled={loading}>
              {t('cancel') || 'Cancel'}
            </Button>
            <Button
              type='button'
              onClick={handleSubmit}
              disabled={loading || !imageFile}>
              {loading ? tUpload('uploadingButton') : t('upload') || 'Upload'}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
