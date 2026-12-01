import type { PlaygroundImageAttachment, PlaygroundImageMimeType, ProviderModelItem } from '../types';

export const MAX_PLAYGROUND_ATTACHMENTS = 4;
export const TARGET_PLAYGROUND_IMAGE_BYTES = 512 * 1024; // 512 KiB target compression
export const MAX_PLAYGROUND_IMAGE_BYTES = 768 * 1024; // 768 KiB backend ceiling per image
export const MAX_PLAYGROUND_TOTAL_ATTACHMENT_BYTES = 2 * 1024 * 1024; // 2 MiB total per message
export const MAX_RAW_PLAYGROUND_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MiB pre-read safety ceiling

export const ALLOWED_PLAYGROUND_IMAGE_MIMES = new Set<PlaygroundImageMimeType>([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);

export const PLAYGROUND_IMAGE_ACCEPT = 'image/jpeg,image/png,image/webp,image/gif';

export function isAllowedPlaygroundImageMime(mime: string): mime is PlaygroundImageMimeType {
  return ALLOWED_PLAYGROUND_IMAGE_MIMES.has(mime.trim().toLowerCase() as PlaygroundImageMimeType);
}

export function estimateDataUrlByteSize(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return 0;
  const b64 = dataUrl.slice(commaIdx + 1).replace(/\s+/g, '');
  if (!b64) return 0;
  let padding = 0;
  if (b64.endsWith('==')) padding = 2;
  else if (b64.endsWith('=')) padding = 1;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

export function extractMimeFromDataUrl(dataUrl: string): PlaygroundImageMimeType | null {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(dataUrl.trim());
  if (!match) return null;
  const mime = match[1].toLowerCase();
  return isAllowedPlaygroundImageMime(mime) ? mime : null;
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kib = bytes / 1024;
  if (kib < 1024) {
    return `${kib >= 100 ? Math.round(kib) : Number(kib.toFixed(1)).toLocaleString('es-ES')} KiB`;
  }
  const mib = kib / 1024;
  return `${mib.toLocaleString('es-ES', { minimumFractionDigits: 1, maximumFractionDigits: 2 })} MiB`;
}

export function modelDeclaresImageInput(model: ProviderModelItem | null | undefined): boolean {
  if (!model || !model.modalities || !Array.isArray(model.modalities.input)) {
    return false;
  }
  return model.modalities.input.some(
    (mod) => typeof mod === 'string' && mod.trim().toLowerCase() === 'image'
  );
}

function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('No se pudo leer el contenido de la imagen.'));
      }
    };
    reader.onerror = () => {
      reject(new Error('No se pudo leer el archivo de imagen seleccionado.'));
    };
    reader.readAsDataURL(file);
  });
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('No se pudo decodificar la imagen seleccionada.'));
    img.src = src;
  });
}

function renderCompressedCanvas(
  img: HTMLImageElement,
  maxEdge: number,
  mimeType: 'image/webp' | 'image/jpeg',
  quality: number
): { dataUrl: string; mimeType: PlaygroundImageMimeType; sizeBytes: number } | null {
  const natW = img.naturalWidth || img.width;
  const natH = img.naturalHeight || img.height;
  if (!natW || !natH) return null;

  const scale = Math.min(1, maxEdge / Math.max(natW, natH));
  const targetW = Math.max(1, Math.round(natW * scale));
  const targetH = Math.max(1, Math.round(natH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    if (mimeType === 'image/jpeg') {
      // Fill transparent regions cleanly with white when falling back to JPEG
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, targetW, targetH);
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, targetW, targetH);

    const dataUrl = canvas.toDataURL(mimeType, quality);
    const actualMime = extractMimeFromDataUrl(dataUrl);
    if (!actualMime) return null;
    return {
      dataUrl,
      mimeType: actualMime,
      sizeBytes: estimateDataUrlByteSize(dataUrl),
    };
  } finally {
    // Release backing bitmap buffer immediately after encoding
    canvas.width = 0;
    canvas.height = 0;
  }
}

export async function preparePlaygroundImageFile(file: File): Promise<PlaygroundImageAttachment> {
  const rawType = (file.type || '').trim().toLowerCase();
  const safeName = file.name && file.name.trim().length > 0 ? file.name.trim().slice(0, 120) : null;

  if (rawType === 'image/svg+xml' || /\.svg$/i.test(safeName ?? '')) {
    throw new Error(
      'Las imágenes SVG no están permitidas por seguridad. Usa JPG, PNG, WebP o GIF.'
    );
  }

  if (!isAllowedPlaygroundImageMime(rawType)) {
    throw new Error(
      `Formato «${rawType || 'desconocido'}» no admitido. Solo se permiten imágenes JPG, PNG, WebP o GIF.`
    );
  }

  if (!Number.isFinite(file.size) || file.size <= 0) {
    throw new Error(`La imagen «${safeName ?? 'adjunta'}» está vacía y no se puede adjuntar.`);
  }

  if (file.size > MAX_RAW_PLAYGROUND_IMAGE_BYTES) {
    throw new Error(
      `La imagen «${safeName ?? 'adjunta'}» (${formatBytesCompact(file.size)}) supera el máximo permitido de 20 MiB antes de comprimirla.`
    );
  }

  const originalDataUrl = await readFileAsDataUrl(file);
  const originalMime = extractMimeFromDataUrl(originalDataUrl);
  if (!originalMime) {
    throw new Error(
      `La imagen «${safeName ?? 'adjunta'}» no tiene una cabecera Base64 de imagen válida (JPG, PNG, WebP o GIF).`
    );
  }
  const originalBytes = estimateDataUrlByteSize(originalDataUrl);
  if (originalBytes <= 0) {
    throw new Error(`La imagen «${safeName ?? 'adjunta'}» no contiene datos válidos.`);
  }

  // Keep images already within the 512 KiB target untouched (preserves animated GIFs & lossless PNGs)
  if (originalBytes > 0 && originalBytes <= TARGET_PLAYGROUND_IMAGE_BYTES) {
    return {
      type: 'image',
      dataUrl: originalDataUrl,
      mimeType: originalMime,
      name: safeName,
      sizeBytes: originalBytes,
    };
  }

  // Compress larger images iteratively to WebP / JPEG <= 512 KiB
  const img = await loadImageElement(originalDataUrl);
  const maxEdges = [2048, 1600, 1280, 1024, 768];
  const qualities = [0.86, 0.76, 0.66, 0.54, 0.42];
  const preferredFormats: Array<'image/webp' | 'image/jpeg'> = ['image/webp', 'image/jpeg'];

  let best: { dataUrl: string; mimeType: PlaygroundImageMimeType; sizeBytes: number } | null = null;

  formatLoop: for (const format of preferredFormats) {
    for (const edge of maxEdges) {
      for (const quality of qualities) {
        const candidate = renderCompressedCanvas(img, edge, format, quality);
        if (!candidate) continue;
        // Skip entire webp format if browser ignored webp request and fell back to png
        if (format === 'image/webp' && candidate.mimeType !== 'image/webp') {
          continue formatLoop;
        }
        if (!best || candidate.sizeBytes < best.sizeBytes) {
          best = candidate;
        }
        if (candidate.sizeBytes <= TARGET_PLAYGROUND_IMAGE_BYTES) {
          return {
            type: 'image',
            dataUrl: candidate.dataUrl,
            mimeType: candidate.mimeType,
            name: safeName,
            sizeBytes: candidate.sizeBytes,
          };
        }
      }
    }
  }

  if (best && best.sizeBytes <= MAX_PLAYGROUND_IMAGE_BYTES) {
    return {
      type: 'image',
      dataUrl: best.dataUrl,
      mimeType: best.mimeType,
      name: safeName,
      sizeBytes: best.sizeBytes,
    };
  }

  if (originalBytes <= MAX_PLAYGROUND_IMAGE_BYTES) {
    return {
      type: 'image',
      dataUrl: originalDataUrl,
      mimeType: originalMime,
      name: safeName,
      sizeBytes: originalBytes,
    };
  }

  throw new Error(
    `La imagen «${safeName ?? 'adjunta'}» sigue superando el límite de 768 KiB tras comprimirla. Reduce su resolución o recórtala.`
  );
}
