import imageCompression from 'browser-image-compression';
import { getDeviceId } from './firestore';

// Allowed image MIME types for input (including HEIC for iPhone support)
const ALLOWED_INPUT_IMAGE_TYPES = [
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
];

// Allowed image MIME types after conversion (for compression)
const ALLOWED_OUTPUT_IMAGE_TYPES = [
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
];

const MAX_INPUT_SIZE = 10 * 1024 * 1024; // 10MB
// Pre-shrink anything bigger than this in the browser before sending, so
// phone photos upload quickly on mobile data / busy Wi-Fi. The server does
// the final resize (1200px), watermark and compression.
const PRESHRINK_ABOVE = 1.5 * 1024 * 1024;
const PRESHRINK_TARGET_MB = 1.2;
const PRESHRINK_MAX_EDGE = 2400;

export type UploadStage = 'preparing' | 'uploading' | 'processing' | 'done';

export interface UploadProgress {
  stage: UploadStage;
  /** Overall progress across all stages, 0–100. */
  percent: number;
}

export type UploadProgressHandler = (progress: UploadProgress) => void;

// Share of the overall bar each stage takes up.
const PREPARE_END = 15;
const UPLOAD_END = 85;
const PROCESS_END = 97;

function isHeicFile(file: File): boolean {
  const fileName = file.name.toLowerCase();
  const fileType = file.type.toLowerCase();
  return (
    fileType === 'image/heic' ||
    fileType === 'image/heif' ||
    fileName.endsWith('.heic') ||
    fileName.endsWith('.heif')
  );
}

/**
 * Converts HEIC/HEIF (iPhone) images to JPEG — browsers and the server can't
 * decode HEIC. Dynamic import: heic2any needs `window`.
 */
async function convertHeicToJpeg(file: File): Promise<File> {
  if (typeof window === 'undefined') {
    throw new Error('HEIC conversion is only available in the browser');
  }
  try {
    const heic2any = (await import('heic2any')).default;
    const converted = await heic2any({
      blob: file,
      toType: 'image/jpeg',
      quality: 0.92,
    });
    const blob = Array.isArray(converted) ? converted[0] : converted;
    return new File([blob], file.name.replace(/\.(heic|heif)$/i, '.jpg'), {
      type: 'image/jpeg',
      lastModified: file.lastModified,
    });
  } catch (error) {
    console.error('Error converting HEIC image:', error);
    throw new Error(
      'Failed to convert HEIC image. Please try converting it to JPEG first.',
    );
  }
}

function validateImageType(file: File): void {
  const fileType = file.type.toLowerCase();
  const fileName = file.name.toLowerCase();
  if (fileType && ALLOWED_INPUT_IMAGE_TYPES.includes(fileType)) return;
  const hasValidExtension = ALLOWED_INPUT_IMAGE_TYPES.some((type) =>
    fileName.endsWith(`.${type.split('/')[1]}`),
  );
  if (hasValidExtension || isHeicFile(file)) return;
  throw new Error(
    'Invalid image type. Please upload a JPEG, PNG, WebP, or HEIC image.',
  );
}

/**
 * Validate, convert HEIC, and pre-shrink large photos in the browser.
 * Reports progress within the "preparing" stage.
 */
export async function prepareImageForUpload(
  file: File,
  onProgress?: UploadProgressHandler,
): Promise<File> {
  if (file.size > MAX_INPUT_SIZE) {
    throw new Error(
      'Image file is too large. Please use an image smaller than 10MB.',
    );
  }
  validateImageType(file);
  onProgress?.({ stage: 'preparing', percent: 1 });

  let processed = file;
  if (isHeicFile(file)) {
    processed = await convertHeicToJpeg(file);
    onProgress?.({ stage: 'preparing', percent: PREPARE_END / 2 });
  }

  if (!ALLOWED_OUTPUT_IMAGE_TYPES.includes(processed.type.toLowerCase())) {
    throw new Error(
      'Unsupported image format after conversion. Please try a different image.',
    );
  }

  if (processed.size > PRESHRINK_ABOVE) {
    const start = isHeicFile(file) ? PREPARE_END / 2 : 1;
    try {
      const shrunk = await imageCompression(processed, {
        maxSizeMB: PRESHRINK_TARGET_MB,
        maxWidthOrHeight: PRESHRINK_MAX_EDGE,
        initialQuality: 0.85,
        useWebWorker: true,
        fileType: 'image/jpeg',
        onProgress: (p) =>
          onProgress?.({
            stage: 'preparing',
            percent: start + ((PREPARE_END - start) * p) / 100,
          }),
      });
      // browser-image-compression returns a Blob-like File named "blob"
      processed = new File([shrunk], processed.name.replace(/\.\w+$/, '.jpg'), {
        type: 'image/jpeg',
        lastModified: processed.lastModified,
      });
    } catch (error) {
      // Not fatal — the server can still handle the original.
      console.warn('Client-side pre-compression failed:', error);
    }
  }

  onProgress?.({ stage: 'preparing', percent: PREPARE_END });
  return processed;
}

/**
 * POST a FormData with real upload progress (fetch can't report it).
 * After the bytes are sent the bar keeps creeping through the "processing"
 * stage while the server compresses, watermarks and saves.
 */
export function postFormWithProgress<T = Record<string, unknown>>(
  url: string,
  formData: FormData,
  onProgress?: UploadProgressHandler,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let creep: ReturnType<typeof setInterval> | null = null;
    const stopCreep = () => {
      if (creep) clearInterval(creep);
      creep = null;
    };

    xhr.open('POST', url);
    xhr.responseType = 'json';
    xhr.timeout = 120_000;

    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      onProgress?.({
        stage: 'uploading',
        percent:
          PREPARE_END + ((UPLOAD_END - PREPARE_END) * e.loaded) / e.total,
      });
    };

    xhr.upload.onload = () => {
      let percent = UPLOAD_END;
      onProgress?.({ stage: 'processing', percent });
      // Ease toward PROCESS_END; the server usually needs 1–4 s.
      creep = setInterval(() => {
        percent += (PROCESS_END - percent) * 0.12;
        onProgress?.({ stage: 'processing', percent });
      }, 250);
    };

    xhr.onload = () => {
      stopCreep();
      const body = (xhr.response ?? {}) as Record<string, unknown>;
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.({ stage: 'done', percent: 100 });
        resolve(body as T);
        return;
      }
      if (xhr.status === 429) {
        const wait = Number(body.retryAfter) || 60;
        reject(
          new Error(
            `Too many uploads right now. Please wait ${wait}s and try again.`,
          ),
        );
        return;
      }
      reject(
        new Error(
          (typeof body.error === 'string' && body.error) ||
            `Upload failed (status ${xhr.status}). Please try again.`,
        ),
      );
    };
    xhr.onerror = () => {
      stopCreep();
      reject(
        new Error(
          'Network error while uploading. Check your connection and try again.',
        ),
      );
    };
    xhr.ontimeout = () => {
      stopCreep();
      reject(new Error('The upload timed out. Please try again.'));
    };

    xhr.send(formData);
  });
}

/** Where a public upload should be queued for admin review. */
export type UploadTarget =
  | { type: 'dish'; dishId: string }
  | { type: 'menu'; menuId: string; mealType: string; category: string };

interface UploadImageOptions {
  /** If true, uploads to request-images folder instead of dish-images */
  isRequest?: boolean;
  /** Turnstile verification token (required if Turnstile is configured on server) */
  turnstileToken?: string;
  /** Internal API key for server-side/script uploads (bypasses Turnstile) */
  internalApiKey?: string;
  /**
   * Queue the image for admin approval. The server records it and only then
   * emails the admin, so a notification always has a matching pending item.
   */
  target?: UploadTarget;
  /** Nickname of the uploader */
  nickname?: string;
  onProgress?: UploadProgressHandler;
}

/**
 * Uploads an image via the server API (sharp compression + watermark).
 * Returns the public URL.
 */
export async function uploadImage(
  file: File,
  options: UploadImageOptions = {},
): Promise<string> {
  const {
    isRequest = false,
    turnstileToken,
    internalApiKey,
    target,
    nickname,
    onProgress,
  } = options;

  const processedFile = await prepareImageForUpload(file, onProgress);

  const formData = new FormData();
  formData.append('image', processedFile);
  formData.append('folder', isRequest ? 'request-images' : 'dish-images');
  if (turnstileToken) formData.append('turnstile-token', turnstileToken);
  if (internalApiKey) formData.append('internal-api-key', internalApiKey);
  if (nickname) formData.append('nickname', nickname);
  if (target) {
    formData.append('deviceId', getDeviceId());
    for (const [key, value] of Object.entries(target)) {
      formData.append(key === 'type' ? 'target' : key, value);
    }
  }

  const result = await postFormWithProgress<{
    success?: boolean;
    url?: string;
    error?: string;
  }>('/api/upload-image', formData, onProgress);

  if (!result.success || !result.url) {
    throw new Error(result.error || 'Failed to upload image');
  }
  return result.url;
}
