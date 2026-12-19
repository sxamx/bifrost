import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

interface InfoTipProps {
  text: string;
  label?: string;
}

export const InfoTip: React.FC<InfoTipProps> = ({ text, label = 'Más información' }) => {
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number; below: boolean } | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const bubbleRef = useRef<HTMLSpanElement | null>(null);
  const tooltipId = useId();

  const visible = pinned || hovered;

  const updatePosition = useCallback(() => {
    const el = btnRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = document.documentElement.clientWidth || window.innerWidth || 360;
    const margin = 12;
    const maxBubbleW = Math.min(260, vw - margin * 2);
    const halfW = maxBubbleW / 2;
    const centerX = rect.left + rect.width / 2;
    const clampedLeft = Math.max(margin + halfW, Math.min(vw - margin - halfW, centerX));
    const height = bubbleRef.current?.getBoundingClientRect().height ?? 110;
    const availableAbove = rect.top - margin - 8;
    const availableBelow = window.innerHeight - rect.bottom - margin - 8;
    const below = availableAbove < height && availableBelow > availableAbove;
    const top = below
      ? Math.max(margin, Math.min(rect.bottom + 8, window.innerHeight - margin - height))
      : Math.min(window.innerHeight - margin, Math.max(rect.top - 8, margin + height));
    setCoords((previous) => previous?.top === top && previous.left === clampedLeft && previous.below === below
      ? previous : { top, left: clampedLeft, below });
  }, []);

  const hasCoords = coords !== null;
  useLayoutEffect(() => {
    if (visible && hasCoords) updatePosition();
  }, [visible, hasCoords, updatePosition]);

  useEffect(() => {
    if (!visible) return;
    updatePosition();
    const onScrollOrResize = () => updatePosition();
    window.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);
    return () => {
      window.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
    };
  }, [visible, updatePosition]);

  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setPinned(false);
        setHovered(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [visible]);

  useEffect(() => {
    if (!pinned) return;
    const onPointerDown = (e: PointerEvent) => {
      if (btnRef.current && btnRef.current.contains(e.target as Node)) return;
      setPinned(false);
      setHovered(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [pinned]);

  return (
    <span
      className={`info-tip-wrap${visible ? ' open' : ''}`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        ref={btnRef}
        type="button"
        className="info-tip-btn"
        aria-label={label}
        aria-expanded={visible}
        aria-describedby={visible ? tooltipId : undefined}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setPinned((prev) => !prev);
        }}
        onFocus={() => setHovered(true)}
        onBlur={() => {
          setHovered(false);
          setPinned(false);
        }}
      >
        <svg
          width="13"
          height="13"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          shapeRendering="geometricPrecision"
        >
          <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.4" />
          <path
            d="M8 7.1V11.2"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <circle cx="8" cy="4.75" r="0.9" fill="currentColor" />
        </svg>
      </button>
      {visible && coords && typeof document !== 'undefined'
        ? createPortal(
            <span
              ref={bubbleRef}
              id={tooltipId}
              role="tooltip"
              className={`info-tip-portal${coords.below ? ' below' : ''}`}
              style={{
                top: coords.top,
                left: coords.left,
              }}
            >
              {text}
            </span>,
            document.body
          )
        : null}
    </span>
  );
};
