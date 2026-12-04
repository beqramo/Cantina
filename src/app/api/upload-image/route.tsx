import { NextRequest, NextResponse } from 'next/server';
import { FieldPath, FieldValue, Timestamp } from 'firebase-admin/firestore';
import { sendEmail } from '@/lib/email';
import { ImageUploadEmail } from '@/components/emails/ImageUploadEmail';
import { adminDb } from '@/lib/firebase-admin';
import { verifyAuthToken } from '@/lib/auth-server';
import {
  uploadRateLimiter,
  getClientIP,
  rateLimitHeaders,
  rateLimitExceededResponse,
  validateOrigin,
  detectSuspiciousRequest,
} from '@/lib/rate-limit';
import { verifyTurnstileToken, isTurnstileConfigured } from '@/lib/turnstile';
import {
  ALLOWED_FOLDERS,
  UploadError,
  UploadFolder,
  deleteStoredImage,
  processAndStoreImage,
} from '@/lib/image-upload-server';

const MEAL_TYPES = ['lunch', 'dinner'] as const;
const CATEGORIES = [
  'Sugestão do Chefe',
  'Dieta Mediterrânica',
  'Alternativa',
  'Vegetariana',
] as const;
const DOC_ID = /^[A-Za-z0-9_-]{1,128}$/;

type Target =
  | { type: 'dish'; dishId: string }
  | {
      type: 'menu';
      menuId: string;
      mealType: (typeof MEAL_TYPES)[number];
      category: (typeof CATEGORIES)[number];
    }
  | null;

function str(formData: FormData, key: string): string {
  const v = formData.get(key);
  return typeof v === 'string' ? v.trim() : '';
}

function parseTarget(formData: FormData): Target {
  const type = str(formData, 'target');
  if (!type) return null;
  if (type === 'dish') {
    const dishId = str(formData, 'dishId');
    if (!DOC_ID.test(dishId)) throw new UploadError('Invalid dish');
    return { type, dishId };
  }
  if (type === 'menu') {
    const menuId = str(formData, 'menuId');
    const mealType = str(formData, 'mealType');
    const category = str(formData, 'category');
    if (
      !DOC_ID.test(menuId) ||
      !(MEAL_TYPES as readonly string[]).includes(mealType) ||
      !(CATEGORIES as readonly string[]).includes(category)
    ) {
      throw new UploadError('Invalid menu item');
    }
    return {
      type,
      menuId,
      mealType: mealType as (typeof MEAL_TYPES)[number],
      category: category as (typeof CATEGORIES)[number],
    };
  }
  throw new UploadError('Invalid upload target');
}

/** Resolve the display name and confirm the target exists before uploading. */
async function resolveTargetName(target: NonNullable<Target>) {
  if (target.type === 'dish') {
    const snap = await adminDb.collection('dishes').doc(target.dishId).get();
    if (!snap.exists) throw new UploadError('Dish not found', 404);
    return (snap.get('name') as string) || 'Dish';
  }
  const snap = await adminDb.collection('menus').doc(target.menuId).get();
  const item = snap.exists
    ? snap.get(new FieldPath(target.mealType, target.category))
    : undefined;
  if (!item) throw new UploadError('Menu item not found', 404);
  return (item.dishName as string) || `${target.category} (${target.mealType})`;
}

function pendingDishImage(imageUrl: string, deviceId: string, nickname: string) {
  return {
    imageUrl,
    uploadedAt: Timestamp.now(),
    deviceId: deviceId || 'unknown',
    ...(nickname ? { nickname } : {}),
  };
}

/**
 * Record the upload so it shows up in the admin approvals queue.
 * Done here with the Admin SDK (not from the browser) so the email is only
 * sent once the pending record really exists.
 */
async function registerPending(
  target: NonNullable<Target>,
  imageUrl: string,
  deviceId: string,
  nickname: string,
): Promise<void> {
  if (target.type === 'dish') {
    // arrayUnion avoids lost updates when two people upload at once.
    await adminDb
      .collection('dishes')
      .doc(target.dishId)
      .update({
        pendingImages: FieldValue.arrayUnion(
          pendingDishImage(imageUrl, deviceId, nickname),
        ),
        updatedAt: Timestamp.now(),
      });
    return;
  }

  const menuRef = adminDb.collection('menus').doc(target.menuId);
  await adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(menuRef);
    const itemPath = new FieldPath(target.mealType, target.category);
    const item = snap.exists ? snap.get(itemPath) : undefined;
    if (!item) throw new UploadError('Menu item not found', 404);

    // The menu item only holds one image. If it already has one (pending or
    // approved) and is linked to a dish, queue the new upload on the dish
    // instead of overwriting — otherwise the earlier image silently vanishes.
    if (item.imageUrl && item.dishId && DOC_ID.test(item.dishId)) {
      const dishRef = adminDb.collection('dishes').doc(item.dishId);
      const dishSnap = await tx.get(dishRef);
      if (dishSnap.exists) {
        tx.update(dishRef, {
          pendingImages: FieldValue.arrayUnion(
            pendingDishImage(imageUrl, deviceId, nickname),
          ),
          updatedAt: Timestamp.now(),
        });
        return;
      }
    }

    tx.update(
      menuRef,
      new FieldPath(target.mealType, target.category, 'imageUrl'),
      imageUrl,
      new FieldPath(target.mealType, target.category, 'imagePendingApproval'),
      true,
      new FieldPath(target.mealType, target.category, 'imageProviderNickname'),
      nickname || FieldValue.delete(),
      'hasPendingImages',
      true,
      'updatedAt',
      Timestamp.now(),
    );
  });
}

export async function POST(request: NextRequest) {
  const clientIP = getClientIP(request);

  // Signed-in admins (session cookie) skip the captcha and the rate limit.
  const isAdmin = request.cookies.has('firebase-auth-token')
    ? !!(await verifyAuthToken())
    : false;

  const rateLimitResult = isAdmin ? null : uploadRateLimiter.check(clientIP);
  if (rateLimitResult && !rateLimitResult.success) {
    console.warn(`[Image Upload] Rate limit exceeded for IP: ${clientIP}`);
    return rateLimitExceededResponse(rateLimitResult);
  }
  const headers = rateLimitResult ? rateLimitHeaders(rateLimitResult) : {};
  const fail = (error: string, status: number) =>
    NextResponse.json({ error }, { status, headers });

  if (!validateOrigin(request)) {
    console.warn(`[Image Upload] Invalid origin from IP: ${clientIP}`);
    return fail('Invalid request origin', 403);
  }

  const suspiciousCheck = detectSuspiciousRequest(request);
  if (suspiciousCheck.suspicious) {
    console.warn(
      `[Image Upload] Suspicious request from ${clientIP}: ${suspiciousCheck.reason}`,
    );
  }

  let storedPath: string | null = null;
  try {
    const formData = await request.formData();
    const file = formData.get('image');
    const folder = (str(formData, 'folder') || 'dish-images') as UploadFolder;
    const nickname = str(formData, 'nickname').slice(0, 60);
    const deviceId = str(formData, 'deviceId').slice(0, 100);

    // Internal API key bypasses Turnstile (for scripts/server-side uploads)
    const internalApiKey = str(formData, 'internal-api-key');
    const hasValidInternalKey =
      !!process.env.INTERNAL_UPLOAD_API_KEY &&
      internalApiKey === process.env.INTERNAL_UPLOAD_API_KEY;

    if (!isAdmin && !hasValidInternalKey && isTurnstileConfigured()) {
      const turnstileToken = str(formData, 'turnstile-token');
      if (!turnstileToken) {
        return fail(
          'Verification required. Please complete the security check.',
          400,
        );
      }
      const turnstileResult = await verifyTurnstileToken(
        turnstileToken,
        clientIP,
      );
      if (!turnstileResult.success) {
        console.warn(
          `[Image Upload] Turnstile verification failed for IP: ${clientIP}`,
        );
        return fail(turnstileResult.error || 'Verification failed', 403);
      }
    }

    if (!(file instanceof File)) return fail('No image provided', 400);

    if (!ALLOWED_FOLDERS.includes(folder)) {
      console.warn(
        `[Image Upload] Invalid folder attempt: ${folder} from IP: ${clientIP}`,
      );
      return fail('Invalid upload folder', 400);
    }

    const target = parseTarget(formData);
    const targetName = target ? await resolveTargetName(target) : null;

    const stored = await processAndStoreImage(file, folder);
    storedPath = stored.path;

    if (target) {
      await registerPending(target, stored.url, deviceId, nickname);
    }
    storedPath = null; // saved and referenced — keep it

    // Notify only for public submissions that are now actually queued.
    const dishName = targetName || str(formData, 'dishName');
    if (target && !isAdmin && dishName) {
      try {
        await sendEmail({
          subject: `New Image Upload for: ${dishName}`,
          react: (
            <ImageUploadEmail
              dishName={dishName}
              nickname={nickname || undefined}
              imageUrl={stored.url}
            />
          ),
        });
      } catch (err) {
        console.error('[Image Upload] Failed to send notification:', err);
      }
    }

    return NextResponse.json(
      {
        success: true,
        url: stored.url,
        originalSize: stored.originalSize,
        compressedSize: stored.compressedSize,
      },
      { headers },
    );
  } catch (error) {
    if (storedPath) await deleteStoredImage(storedPath);
    if (error instanceof UploadError) return fail(error.message, error.status);
    console.error('[Image Upload] Error:', error);
    return fail('Failed to upload image. Please try again.', 500);
  }
}
