import { describe, expect, it } from 'vitest';
import {
  estimateDataUrlByteSize,
  extractMimeFromDataUrl,
  formatBytesCompact,
  isAllowedPlaygroundImageMime,
  modelDeclaresImageInput,
  preparePlaygroundImageFile,
} from '../utils/playgroundImages';
import type { ProviderModelItem } from '../types';

describe('panel/src/utils/playgroundImages.ts', () => {
  it('validates allowed image MIME types and rejects SVG / non-image formats', () => {
    expect(isAllowedPlaygroundImageMime('image/jpeg')).toBe(true);
    expect(isAllowedPlaygroundImageMime('image/png')).toBe(true);
    expect(isAllowedPlaygroundImageMime('image/webp')).toBe(true);
    expect(isAllowedPlaygroundImageMime('image/gif')).toBe(true);
    expect(isAllowedPlaygroundImageMime('IMAGE/WEBP')).toBe(true);

    expect(isAllowedPlaygroundImageMime('image/svg+xml')).toBe(false);
    expect(isAllowedPlaygroundImageMime('application/pdf')).toBe(false);
    expect(isAllowedPlaygroundImageMime('text/plain')).toBe(false);
    expect(isAllowedPlaygroundImageMime('')).toBe(false);
  });

  it('extracts MIME and computes exact byte size from base64 data URLs', () => {
    // "hello" (5 bytes) -> "aGVsbG8="
    const sample = 'data:image/png;base64,aGVsbG8=';
    expect(extractMimeFromDataUrl(sample)).toBe('image/png');
    expect(estimateDataUrlByteSize(sample)).toBe(5);

    // "abcd" (4 bytes) -> "YWJjZA=="
    const sample2 = 'data:image/webp;base64,YWJjZA==';
    expect(extractMimeFromDataUrl(sample2)).toBe('image/webp');
    expect(estimateDataUrlByteSize(sample2)).toBe(4);

    // Rejects disallowed SVG data URL
    expect(extractMimeFromDataUrl('data:image/svg+xml;base64,PHN2Zz4=')).toBeNull();
    expect(extractMimeFromDataUrl('https://example.com/a.png')).toBeNull();
  });

  it('formats byte sizes cleanly and detects model image modality declaration', () => {
    expect(formatBytesCompact(512)).toBe('512 B');
    expect(formatBytesCompact(153600)).toBe('150 KiB');
    expect(formatBytesCompact(1024 * 1024 * 1.5)).toContain('MiB');

    const visionModel: ProviderModelItem = {
      fullId: 'google/gemini-2.5-flash:free',
      providerId: 'google',
      modelId: 'gemini-2.5-flash:free',
      name: 'Gemini 2.5 Flash',
      modalities: { input: ['text', 'image'], output: ['text'] },
    };
    const textOnlyModel: ProviderModelItem = {
      fullId: 'groq/llama-3.3-70b-versatile',
      providerId: 'groq',
      modelId: 'llama-3.3-70b-versatile',
      name: 'Llama 3.3 70B',
      modalities: { input: ['text'], output: ['text'] },
    };
    const undeclaredModel: ProviderModelItem = {
      fullId: 'custom/unknown',
      providerId: 'custom',
      modelId: 'unknown',
      name: 'Unknown',
    };

    expect(modelDeclaresImageInput(visionModel)).toBe(true);
    expect(modelDeclaresImageInput(textOnlyModel)).toBe(false);
    expect(modelDeclaresImageInput(undeclaredModel)).toBe(false);
    expect(modelDeclaresImageInput(null)).toBe(false);
  });

  it('rejects SVG files and unsupported MIME types in preparePlaygroundImageFile', async () => {
    const svgFile = new File(['<svg></svg>'], 'diagram.svg', { type: 'image/svg+xml' });
    await expect(preparePlaygroundImageFile(svgFile)).rejects.toThrow(/SVG/i);

    const disguisedSvg = new File(['<svg></svg>'], 'evil.svg', { type: 'image/png' });
    await expect(preparePlaygroundImageFile(disguisedSvg)).rejects.toThrow(/SVG/i);

    const pdfFile = new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' });
    await expect(preparePlaygroundImageFile(pdfFile)).rejects.toThrow(/no admitido/i);
  });
});
