import { BadRequestException } from '@nestjs/common';

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'application/octet-stream',
]);

const ALLOWED_IMAGE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
]);

export type UploadedImageFile = {
  buffer: Buffer;
  mimetype: string;
  originalname: string;
  size: number;
};

export function normalizeBase64Image(value: string): string {
  const trimmed = value.trim();
  const match = trimmed.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/);
  return (match?.[1] ?? trimmed).trim();
}

export function imageFromUploadOrBase64(
  file: UploadedImageFile | undefined,
  base64: string | undefined,
  fieldName: string,
): string {
  if (file) {
    const extension = file.originalname
      .slice(file.originalname.lastIndexOf('.'))
      .toLowerCase();
    const mimeAllowed = ALLOWED_IMAGE_MIME_TYPES.has(file.mimetype);
    const extensionAllowed = ALLOWED_IMAGE_EXTENSIONS.has(extension);

    if (!mimeAllowed && !extensionAllowed) {
      throw new BadRequestException(
        `${fieldName} must be a JPEG, PNG, or WebP image`,
      );
    }

    if (!file.buffer?.length) {
      throw new BadRequestException(`${fieldName} file is empty`);
    }

    const base64 = file.buffer.toString('base64');
    assertValidImageBase64(base64, fieldName);
    return base64;
  }

  if (!base64?.trim()) {
    throw new BadRequestException(
      `${fieldName} is required. Upload an image file or send a base64 string.`,
    );
  }

  const normalized = normalizeBase64Image(base64);
  assertValidImageBase64(normalized, fieldName);
  return normalized;
}

export function assertValidImageBase64(base64: string, fieldName: string): void {
  if (base64.length < 100) {
    throw new BadRequestException(`${fieldName} is not a valid image payload`);
  }

  const isJpeg = base64.startsWith('/9j/');
  const isPng = base64.startsWith('iVBORw0KGgo');
  const isWebp = base64.startsWith('UklGR');

  if (!isJpeg && !isPng && !isWebp) {
    throw new BadRequestException(
      `${fieldName} must be a valid JPEG, PNG, or WebP file`,
    );
  }
}
