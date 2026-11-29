import { describe, expect, it } from 'vitest';
import { safeExternalHref } from '../utils/safeExternalHref';

describe('safeExternalHref (SEC-13)', () => {
  it('accepts valid https and http URLs', () => {
    expect(safeExternalHref('https://models.dev')).toBe('https://models.dev/');
    expect(safeExternalHref('https://epoch.ai/benchmarks?tab=eci#top')).toBe(
      'https://epoch.ai/benchmarks?tab=eci#top'
    );
    expect(safeExternalHref('  http://127.0.0.1:8080/docs  ')).toBe('http://127.0.0.1:8080/docs');
  });

  it('rejects javascript:, data:, file:, vbscript:, relative and control-char URLs', () => {
    expect(safeExternalHref('javascript:alert(1)')).toBeNull();
    expect(safeExternalHref('JAVASCRIPT:alert(1)')).toBeNull();
    expect(safeExternalHref('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(safeExternalHref('vbscript:msgbox(1)')).toBeNull();
    expect(safeExternalHref('file:///etc/passwd')).toBeNull();
    expect(safeExternalHref('//evil.example/phish')).toBeNull();
    expect(safeExternalHref('/relative/path')).toBeNull();
    expect(safeExternalHref('https://example.com/\nfoo')).toBeNull();
    expect(safeExternalHref('')).toBeNull();
    expect(safeExternalHref('   ')).toBeNull();
    expect(safeExternalHref(null)).toBeNull();
    expect(safeExternalHref(undefined)).toBeNull();
  });
});
