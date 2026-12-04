import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebase-admin';
import { sendEmail } from '@/lib/email';
import { DishRequestEmail } from '@/components/emails/DishRequestEmail';
import { DishCategory, DishTag, DishStatus } from '@/types';
import { Timestamp } from 'firebase-admin/firestore';
import {
  requestRateLimiter,
  getClientIP,
  rateLimitHeaders,
  rateLimitExceededResponse,
  validateOrigin,
} from '@/lib/rate-limit';
import {
  UploadError,
  deleteStoredImage,
  processAndStoreImage,
} from '@/lib/image-upload-server';
import { verifyTurnstileToken, isTurnstileConfigured } from '@/lib/turnstile';

// Helper to generate search tokens
// ... (omitted for brevity, keep existing function)
function generateSearchTokens(name: string): string[] {
  const tokens = new Set<string>();
  const normalized = name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();

  if (normalized.length > 0) tokens.add(normalized);

  const words = normalized.split(/\s+/).filter((w) => w.length > 0);
  words.forEach((word) => {
    tokens.add(word);
    const minPrefix = word.length <= 4 ? 2 : 3;
    for (let i = minPrefix; i <= word.length; i++) {
      tokens.add(word.substring(0, i));
    }
  });

  const originalLower = name.toLowerCase().trim();
  if (originalLower.length > 0 && originalLower !== normalized) {
    tokens.add(originalLower);
  }

  return Array.from(tokens);
}

export async function POST(request: NextRequest) {
  const clientIP = getClientIP(request);

  // Rate Limiting
  const rateLimitResult = requestRateLimiter.check(clientIP);
  if (!rateLimitResult.success) {
    console.warn(`[Dish Request] Rate limit exceeded for IP: ${clientIP}`);
    return rateLimitExceededResponse(rateLimitResult);
  }

  if (!validateOrigin(request)) {
    return NextResponse.json(
      { error: 'Invalid request origin' },
      { status: 403, headers: rateLimitHeaders(rateLimitResult) },
    );
  }

  let storedPath: string | null = null;
  try {
    // The form posts multipart (with the optional photo) so a single
    // Turnstile token covers both the image and the request. A Turnstile
    // token is single-use: splitting this into two calls made the second
    // one always fail. JSON (no photo) is still accepted.
    const isMultipart = (request.headers.get('content-type') || '').includes(
      'multipart/form-data',
    );
    let name: string;
    let category: string | null;
    let tags: DishTag[];
    let requestedBy: string;
    let nickname: string | null;
    let turnstileToken: string;
    let imageFile: File | null = null;
    let imageUrl: string | null = null;

    if (isMultipart) {
      const form = await request.formData();
      const get = (k: string) => {
        const v = form.get(k);
        return typeof v === 'string' ? v.trim() : '';
      };
      name = get('name');
      category = get('category') || null;
      requestedBy = get('requestedBy');
      nickname = get('nickname') || null;
      turnstileToken = get('turnstileToken');
      try {
        tags = JSON.parse(get('tags') || '[]');
      } catch {
        tags = [];
      }
      const img = form.get('image');
      if (img instanceof File && img.size > 0) imageFile = img;
    } else {
      const data = await request.json();
      name = (data.name || '').trim();
      category = data.category || null;
      tags = data.tags || [];
      requestedBy = data.requestedBy || '';
      nickname = data.nickname || null;
      turnstileToken = data.turnstileToken || '';
    }
    if (!Array.isArray(tags)) tags = [];
    tags = tags.filter((t) => typeof t === 'string').slice(0, 20);

    // Turnstile Verification
    if (isTurnstileConfigured()) {
      if (!turnstileToken) {
        return NextResponse.json(
          { error: 'Verification required' },
          { status: 400, headers: rateLimitHeaders(rateLimitResult) },
        );
      }

      const turnstileResult = await verifyTurnstileToken(
        turnstileToken,
        clientIP,
      );
      if (!turnstileResult.success) {
        console.warn(
          `[Dish Request] Turnstile verification failed: ${turnstileResult.error}`,
        );
        return NextResponse.json(
          { error: turnstileResult.error || 'Verification failed' },
          { status: 403, headers: rateLimitHeaders(rateLimitResult) },
        );
      }
    }

    if (!name || !requestedBy) {
      return NextResponse.json(
        { error: 'Name and requestedBy are required' },
        { status: 400, headers: rateLimitHeaders(rateLimitResult) },
      );
    }

    if (imageFile) {
      const stored = await processAndStoreImage(imageFile, 'request-images');
      storedPath = stored.path;
      imageUrl = stored.url;
    }

    const now = Timestamp.now();
    const nameTokens = generateSearchTokens(name);

    // Create dish in Firestore
    const dishData = {
      name,
      nameTokens,
      imageUrl: imageUrl || '',
      images: imageUrl ? [imageUrl] : [],
      category: category || null,
      tags: tags || [],
      status: 'pending' as DishStatus,
      requestedBy,
      nickname: nickname || null,
      imageProviderNickname: null,
      thumbsUp: 0,
      thumbsDown: 0,
      createdAt: now,
      updatedAt: now,
    };

    const docRef = await adminDb.collection('dishes').add(dishData);
    storedPath = null; // referenced by the new dish — keep it

    // Send email notification
    const subject = `New Dish Request: ${name}`;

    // Await so the serverless function isn't frozen before it sends.
    await sendEmail({
      subject,
      react: (
        <DishRequestEmail
          name={name}
          requestedBy={requestedBy}
          nickname={nickname || undefined}
          imageUrl={imageUrl || undefined}
          category={category || undefined}
          tags={tags}
        />
      ),
    }).catch((error) =>
      console.error('Failed to send dish request email:', error),
    );

    return NextResponse.json(
      {
        success: true,
        id: docRef.id,
      },
      { headers: rateLimitHeaders(rateLimitResult) },
    );
  } catch (error) {
    if (storedPath) await deleteStoredImage(storedPath);
    if (error instanceof UploadError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.status, headers: rateLimitHeaders(rateLimitResult) },
      );
    }
    console.error('Error creating dish request:', error);
    return NextResponse.json(
      { error: 'Failed to create dish request' },
      { status: 500, headers: rateLimitHeaders(rateLimitResult) },
    );
  }
}
