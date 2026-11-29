import { describe, it, expect } from 'vitest';
import { getUploadValidationError, isResizableOversizedImage } from './intake';
import { MAX_UPLOAD_FILE_SIZE_BYTES } from '../../constants/upload';

function createMockFile(size: number, type: string): File {
  const blob = new Blob(['x'.repeat(Math.min(size, 1024))], { type });
  const file = new File([blob], 'test', { type });
  Object.defineProperty(file, 'size', { value: size, writable: false });
  return file;
}

describe('isResizableOversizedImage', () => {
  it('returns true for oversized JPEG files', () => {
    const file = createMockFile(MAX_UPLOAD_FILE_SIZE_BYTES + 1024, 'image/jpeg');
    expect(isResizableOversizedImage(file)).toBe(true);
  });

  it('returns true for oversized PNG files', () => {
    const file = createMockFile(MAX_UPLOAD_FILE_SIZE_BYTES + 1024, 'image/png');
    expect(isResizableOversizedImage(file)).toBe(true);
  });

  it('returns true for oversized image/jpg files', () => {
    const file = createMockFile(MAX_UPLOAD_FILE_SIZE_BYTES + 1024, 'image/jpg');
    expect(isResizableOversizedImage(file)).toBe(true);
  });

  it('returns false for oversized non-image files', () => {
    const file = createMockFile(MAX_UPLOAD_FILE_SIZE_BYTES + 1024, 'application/pdf');
    expect(isResizableOversizedImage(file)).toBe(false);
  });

  it('returns false for oversized video files', () => {
    const file = createMockFile(MAX_UPLOAD_FILE_SIZE_BYTES + 1024, 'video/mp4');
    expect(isResizableOversizedImage(file)).toBe(false);
  });

  it('returns false for small image files (under limit)', () => {
    const file = createMockFile(1024, 'image/jpeg');
    expect(isResizableOversizedImage(file)).toBe(false);
  });

  it('returns false for small non-image files', () => {
    const file = createMockFile(1024, 'application/pdf');
    expect(isResizableOversizedImage(file)).toBe(false);
  });

  it('returns false for files exactly at the size limit', () => {
    const file = createMockFile(MAX_UPLOAD_FILE_SIZE_BYTES, 'image/jpeg');
    expect(isResizableOversizedImage(file)).toBe(false);
  });
});

describe('upload file size validation', () => {
  it('rejects a file exceeding MAX_UPLOAD_FILE_SIZE_BYTES', () => {
    const file = createMockFile(MAX_UPLOAD_FILE_SIZE_BYTES + 1, 'image/jpeg');
    expect(getUploadValidationError(file)).toBe(
      'Image exceeds the 10 MB limit. Resize it before uploading.',
    );
  });

  it('accepts a file under MAX_UPLOAD_FILE_SIZE_BYTES', () => {
    const file = createMockFile(MAX_UPLOAD_FILE_SIZE_BYTES - 1, 'image/jpeg');
    expect(getUploadValidationError(file)).toBeNull();
  });
});
