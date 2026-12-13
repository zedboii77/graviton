import type { ImageAttachment } from '@graviton/shared';

export const MAX_IMAGE_INPUT_BYTES = 50 * 1024 * 1024; // 50 MiB raw input safety cap
export const IMAGE_MAX_DIMENSION = 2048;
export const IMAGE_OPTIMIZE_DIMENSION_THRESHOLD_BYTES = 750 * 1024; // 750 KiB
export const IMAGE_TARGET_RAW_BYTES = 2 * 1024 * 1024; // 2 MiB binary (~2.67 MiB base64)
export const IMAGE_HARD_MAX_RAW_BYTES = 4 * 1024 * 1024; // 4 MiB binary (~5.33 MiB base64)
export const MAX_TOTAL_IMAGES_BASE64_BYTES = 16 * 1024 * 1024; // 16 MiB base64 per message

export interface ImageAttachmentResult {
  attachment?: ImageAttachment;
  notice?: string;
  error?: string;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function estimateTotalImageBase64Bytes(images: readonly ImageAttachment[]): number {
  let total = 0;
  for (const img of images) {
    total += img.dataBase64.length;
  }
  return total;
}

function readBlobAsBase64(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result ?? '');
      const commaIdx = dataUrl.indexOf(',');
      const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : '';
      resolve(base64 || null);
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });
}

function loadDecodedImage(
  blob: Blob,
): Promise<{ img: HTMLImageElement; width: number; height: number } | null> {
  if (
    typeof window === 'undefined' ||
    typeof Image === 'undefined' ||
    typeof URL === 'undefined' ||
    !URL.createObjectURL
  ) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let objectUrl = '';
    try {
      objectUrl = URL.createObjectURL(blob);
    } catch {
      resolve(null);
      return;
    }
    const img = new Image();
    const finish = (result: { img: HTMLImageElement; width: number; height: number } | null) => {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // ignore revoke failures
      }
      resolve(result);
    };
    img.onload = () => {
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;
      if (width > 0 && height > 0) {
        finish({ img, width, height });
      } else {
        finish(null);
      }
    };
    img.onerror = () => finish(null);
    img.src = objectUrl;
  });
}

function renderResizedBlob(
  img: HTMLImageElement,
  srcWidth: number,
  srcHeight: number,
  maxDimension: number,
  mimeType: 'image/png' | 'image/jpeg',
  quality?: number,
): Promise<Blob | null> {
  if (typeof document === 'undefined') return Promise.resolve(null);
  const longestEdge = Math.max(srcWidth, srcHeight);
  const scale = longestEdge > maxDimension ? maxDimension / longestEdge : 1;
  const targetWidth = Math.max(1, Math.round(srcWidth * scale));
  const targetHeight = Math.max(1, Math.round(srcHeight * scale));

  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.resolve(null);

  if (mimeType === 'image/jpeg') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetWidth, targetHeight);
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, targetWidth, targetHeight);

  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

async function optimizeOversizedImage(file: File): Promise<{ blob: Blob; optimized: boolean }> {
  // Preserve small animated GIFs and SVGs as-is.
  if (
    (file.type === 'image/gif' || file.type === 'image/svg+xml') &&
    file.size <= IMAGE_TARGET_RAW_BYTES
  ) {
    return { blob: file, optimized: false };
  }

  // Fast path: compact images don't need decoding or re-encoding.
  if (file.size <= IMAGE_OPTIMIZE_DIMENSION_THRESHOLD_BYTES) {
    return { blob: file, optimized: false };
  }

  const decoded = await loadDecodedImage(file);
  if (!decoded) {
    return { blob: file, optimized: false };
  }

  const needsResize = Math.max(decoded.width, decoded.height) > IMAGE_MAX_DIMENSION;
  const needsShrink = file.size > IMAGE_TARGET_RAW_BYTES;
  if (!needsResize && !needsShrink) {
    return { blob: file, optimized: false };
  }

  let bestBlob: Blob | null = null;
  const consider = (candidate: Blob | null) => {
    if (!candidate || candidate.size <= 0) return;
    if (!bestBlob || candidate.size < bestBlob.size) {
      bestBlob = candidate;
    }
  };

  // For oversized PNGs (e.g. 4K UI screenshots), try lossless downscaled PNG first so text stays sharp.
  if (file.type === 'image/png' && needsResize) {
    const downscaledPng = await renderResizedBlob(
      decoded.img,
      decoded.width,
      decoded.height,
      IMAGE_MAX_DIMENSION,
      'image/png',
    );
    consider(downscaledPng);
    if (downscaledPng && downscaledPng.size <= IMAGE_TARGET_RAW_BYTES && downscaledPng.size < file.size) {
      return { blob: downscaledPng, optimized: true };
    }
  }

  const jpegAttempts: Array<{ maxDim: number; quality: number }> = [
    { maxDim: IMAGE_MAX_DIMENSION, quality: 0.86 },
    { maxDim: IMAGE_MAX_DIMENSION, quality: 0.76 },
    { maxDim: IMAGE_MAX_DIMENSION, quality: 0.66 },
    { maxDim: 1600, quality: 0.76 },
    { maxDim: 1280, quality: 0.70 },
  ];

  for (const attempt of jpegAttempts) {
    const candidate = await renderResizedBlob(
      decoded.img,
      decoded.width,
      decoded.height,
      attempt.maxDim,
      'image/jpeg',
      attempt.quality,
    );
    consider(candidate);
    if (candidate && candidate.size <= IMAGE_TARGET_RAW_BYTES && candidate.size < file.size) {
      return { blob: candidate, optimized: true };
    }
  }

  if (bestBlob && (bestBlob as Blob).size < file.size) {
    return { blob: bestBlob, optimized: true };
  }
  return { blob: file, optimized: false };
}

/**
 * Prepares a dropped/pasted/selected image file for attachment.
 * Automatically downscales and compresses large images (e.g. 4K 12 MB photos/screenshots)
 * so they upload reliably, stay within server/provider limits, and avoid bloating session storage.
 */
export async function prepareImageAttachment(
  file: File,
  existingImages: readonly ImageAttachment[] = [],
): Promise<ImageAttachmentResult> {
  if (!file.type.startsWith('image/')) {
    return {};
  }

  const name = file.name || 'pasted-image.png';
  if (file.size > MAX_IMAGE_INPUT_BYTES) {
    return {
      error: `"${name}" is too large (${formatByteSize(file.size)}). Maximum supported image size is ${formatByteSize(MAX_IMAGE_INPUT_BYTES)}.`,
    };
  }

  const { blob, optimized } = await optimizeOversizedImage(file);
  if (blob.size > IMAGE_HARD_MAX_RAW_BYTES) {
    return {
      error: `"${name}" is too large (${formatByteSize(blob.size)}) even after compression. Please use an image under ${formatByteSize(IMAGE_HARD_MAX_RAW_BYTES)}.`,
    };
  }

  const dataBase64 = await readBlobAsBase64(blob);
  if (!dataBase64) {
    return {
      error: `Could not read "${name}". The image may be corrupted or in an unsupported format.`,
    };
  }

  const existingBytes = estimateTotalImageBase64Bytes(existingImages);
  if (existingBytes + dataBase64.length > MAX_TOTAL_IMAGES_BASE64_BYTES) {
    return {
      error: `Cannot attach "${name}" — total attached images would exceed the ${formatByteSize(MAX_TOTAL_IMAGES_BASE64_BYTES)} message limit. Remove an image first.`,
    };
  }

  const mimeType = blob.type || file.type || 'image/png';
  const attachment: ImageAttachment = {
    id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name,
    mimeType,
    dataBase64,
  };

  return {
    attachment,
    ...(optimized
      ? { notice: `Optimized "${name}" (${formatByteSize(file.size)} → ${formatByteSize(blob.size)})` }
      : {}),
  };
}
