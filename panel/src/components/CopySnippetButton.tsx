import { useEffect, useRef, useState } from 'react';
import { copyTextToClipboard } from '../clipboard';

export function CopySnippetButton({ value, icon = false }: { value: string; icon?: boolean }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number>();
  const request = useRef(0);

  useEffect(() => {
    setCopied(false);
    return () => {
      request.current++;
      window.clearTimeout(timer.current);
    };
  }, [value]);

  async function copy() {
    const id = ++request.current;
    window.clearTimeout(timer.current);
    setCopied(false);
    const success = await copyTextToClipboard(value);
    if (id !== request.current || !success) return;
    setCopied(true);
    timer.current = window.setTimeout(() => setCopied(false), 1800);
  }

  return (
    <button type="button" className="btn btn-secondary btn-sm" onClick={() => void copy()}>
      {copied ? 'Copiado' : 'Copiar'}{icon && <span aria-hidden="true"> {copied ? '✓' : '⧉'}</span>}
    </button>
  );
}
