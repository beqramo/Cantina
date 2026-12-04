/**
 * Server-only image pipeline shared by the upload API routes:
 * validate → compress (sharp, webp, watermark) → store in Firebase Storage.
 */
import path from 'node:path';
import sharp from 'sharp';
import { adminStorage } from '@/lib/firebase-admin';

// Max output size in bytes (500KB)
const MAX_OUTPUT_SIZE = 500 * 1024;
// Max width for images
const MAX_WIDTH = 1200;
// Max input size (10MB)
export const MAX_INPUT_SIZE = 10 * 1024 * 1024;
// Allowed input MIME types
const ALLOWED_TYPES = [
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
];

export type UploadFolder = 'dish-images' | 'request-images';
export const ALLOWED_FOLDERS: UploadFolder[] = ['dish-images', 'request-images'];

// Bundled font so Pango never falls back to a missing system font (tofu boxes).
// Must be force-included in each serverless bundle that uses this module via
// outputFileTracingIncludes in next.config.ts.
const WATERMARK_FONT_FILE = path.join(
  process.cwd(),
  'src/lib/watermark-font.ttf',
);
const WATERMARK_FONT_FAMILY = 'Noto Sans';

/** An error whose message is safe to show to the uploader. */
export class UploadError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

/**
 * Render a "Cantina-ipb" watermark using sharp's native text input (Pango-based).
 * Loads a bundled TTF via `fontfile` so rendering does not depend on the
 * environment having system fonts installed — otherwise Pango/fontconfig
 * resolves no glyphs and draws tofu boxes (squares) instead of letters.
 * Returns null if text rendering is unavailable in the environment.
 */
const watermarkCache = new Map<number, Buffer | null>();

async function renderWatermark(targetWidth: number): Promise<Buffer | null> {
  if (watermarkCache.has(targetWidth)) return watermarkCache.get(targetWidth)!;
  const buf = await renderWatermarkUncached(targetWidth);
  watermarkCache.set(targetWidth, buf);
  return buf;
}

async function renderWatermarkUncached(
  targetWidth: number,
): Promise<Buffer | null> {
  try {
    return await sharp({
      text: {
        text: '<span foreground="#ffffffcc" weight="bold">Cantina-ipb</span>',
        font: WATERMARK_FONT_FAMILY,
        fontfile: WATERMARK_FONT_FILE,
        rgba: true,
        width: targetWidth,
        align: 'left',
      },
    })
      .png()
      .toBuffer();
  } catch (err) {
    console.warn(
      '[Image Compression] Watermark text rendering unavailable, skipping watermark:',
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

async function encode(
  input: Buffer,
  width: number,
  watermarkWidth: number,
  quality: number,
): Promise<Buffer> {
  let instance = sharp(input).rotate().resize(width, undefined, {
    withoutEnlargement: true,
    fit: 'inside',
  });
  const watermark = await renderWatermark(watermarkWidth);
  if (watermark) {
    instance = instance.composite([
      { input: watermark, gravity: 'southwest', blend: 'over' },
    ]);
  }
  return instance
    .webp({ quality, effort: 4, smartSubsample: true })
    .toBuffer();
}

/**
 * Compress to webp under MAX_OUTPUT_SIZE with a bottom-left watermark.
 * Tries a few quality steps, then smaller sizes.
 */
async function compressImage(buffer: Buffer, width: number): Promise<Buffer> {
  const targetWidth = Math.min(width, MAX_WIDTH);
  const watermarkWidth = Math.max(180, Math.floor(targetWidth * 0.25));

  for (const quality of [82, 68, 52, 38]) {
    const out = await encode(buffer, targetWidth, watermarkWidth, quality);
    console.log(
      `[Image Compression] q${quality} @${targetWidth}px → ${(out.length / 1024).toFixed(1)}KB`,
    );
    if (out.length <= MAX_OUTPUT_SIZE) return out;
  }

  const smaller = await encode(buffer, Math.min(targetWidth, 800), 200, 60);
  if (smaller.length <= MAX_OUTPUT_SIZE) return smaller;

  return encode(buffer, Math.min(targetWidth, 600), 160, 40);
}

export interface StoredImage {
  url: string;
  /** Storage object path, for cleanup if the follow-up DB write fails. */
  path: string;
  originalSize: number;
  compressedSize: number;
}

/**
 * Validate, compress and store an uploaded image. Throws UploadError for
 * problems the user can fix (bad type, too large, corrupt file).
 */
export async function processAndStoreImage(
  file: File,
  folder: UploadFolder,
): Promise<StoredImage> {
  const fileType = (file.type || '').toLowerCase();
  const fileName = (file.name || '').toLowerCase();
  const isValidType =
    ALLOWED_TYPES.includes(fileType) ||
    fileName.endsWith('.heic') ||
    fileName.endsWith('.heif');
  if (!isValidType) {
    throw new UploadError(
      'Invalid image type. Please upload a JPEG, PNG, WebP, or HEIC image.',
    );
  }
  if (file.size > MAX_INPUT_SIZE) {
    throw new UploadError(
      'Image file is too large. Please use an image smaller than 10MB.',
    );
  }

  const inputBuffer = Buffer.from(await file.arrayBuffer());

  // Deep validation: make sure the bytes really are an image (catches
  // spoofed MIME types).
  let width: number;
  try {
    const metadata = await sharp(inputBuffer).metadata();
    if (!metadata.format || !metadata.width || !metadata.height) {
      throw new Error('Invalid image data');
    }
    if (metadata.width > 10000 || metadata.height > 10000) {
      throw new UploadError('Image dimensions are too large');
    }
    // EXIF orientations 5–8 swap width and height once rotated.
    width =
      metadata.orientation && metadata.orientation >= 5
        ? metadata.height
        : metadata.width;
  } catch (err) {
    if (err instanceof UploadError) throw err;
    throw new UploadError(
      'Invalid image file. The file appears to be corrupted or not a valid image.',
    );
  }

  const compressed = await compressImage(inputBuffer, width);
  console.log(
    `[Image Upload] ${(inputBuffer.length / 1024).toFixed(1)}KB → ${(
      compressed.length / 1024
    ).toFixed(1)}KB`,
  );

  const objectPath = `${folder}/${Date.now()}_${Math.random()
    .toString(36)
    .substring(2, 9)}.webp`;
  const bucket = adminStorage.bucket(
    process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET,
  );
  const fileRef = bucket.file(objectPath);
  await fileRef.save(compressed, {
    resumable: false,
    metadata: {
      contentType: 'image/webp',
      cacheControl: 'public, max-age=31536000, immutable',
      metadata: {
        originalName: file.name,
        originalSize: inputBuffer.length.toString(),
        compressedSize: compressed.length.toString(),
      },
    },
  });
  await fileRef.makePublic();

  return {
    url: `https://storage.googleapis.com/${bucket.name}/${objectPath}`,
    path: objectPath,
    originalSize: inputBuffer.length,
    compressedSize: compressed.length,
  };
}

/** Best-effort removal of a stored object (e.g. when the DB write failed). */
export async function deleteStoredImage(objectPath: string): Promise<void> {
  try {
    await adminStorage
      .bucket(process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET)
      .file(objectPath)
      .delete({ ignoreNotFound: true });
  } catch (err) {
    console.error('[Image Upload] Failed to clean up', objectPath, err);
  }
}
