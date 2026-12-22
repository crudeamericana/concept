import { useId } from 'react';

interface YarnIconProps {
  size?: number;
  className?: string;
}

/**
 * Minimal geometric ball-of-yarn brand mark.
 * Uses currentColor for the wound skein and warm amber accent for the trailing strand.
 */
export function YarnIcon({ size = 22, className }: YarnIconProps) {
  const clipId = `yarn-ball-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      strokeLinecap="round"
      className={className}
      aria-hidden="true"
    >
      <defs>
        <clipPath id={clipId}>
          <circle cx="10.8" cy="11.5" r="7.6" />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clipId})`}>
        <path d="M2.6 10.2 C6.0 6.0, 11.8 4.6, 18.6 6.2" stroke="currentColor" strokeWidth="1.5" />
        <path d="M2.8 13.8 C6.5 9.2, 12.4 8.0, 19.2 9.6" stroke="currentColor" strokeWidth="1.5" />
        <path d="M3.9 17.5 C7.5 12.8, 13.2 11.6, 19.6 13.2" stroke="currentColor" strokeWidth="1.5" />
        <path d="M5.0 4.0 C7.9 9.0, 8.4 14.5, 6.8 19.5" stroke="var(--bg-canvas, #F7F6F2)" strokeWidth="2.8" />
        <path d="M5.0 4.0 C7.9 9.0, 8.4 14.5, 6.8 19.5" stroke="currentColor" strokeWidth="1.5" />
        <path d="M8.8 3.2 C11.7 8.4, 12.2 14.2, 10.5 19.7" stroke="var(--bg-canvas, #F7F6F2)" strokeWidth="2.8" />
        <path d="M8.8 3.2 C11.7 8.4, 12.2 14.2, 10.5 19.7" stroke="currentColor" strokeWidth="1.5" />
        <path d="M12.9 3.5 C15.3 8.2, 15.9 12.8, 14.8 18.3" stroke="var(--bg-canvas, #F7F6F2)" strokeWidth="2.8" />
        <path d="M12.9 3.5 C15.3 8.2, 15.9 12.8, 14.8 18.3" stroke="var(--accent-solid, #C88A16)" strokeWidth="1.5" />
      </g>
      <circle cx="10.8" cy="11.5" r="7.6" stroke="currentColor" strokeWidth="1.55" />
      <path d="M16.0 17.2 C17.5 18.8, 19.0 19.2, 20.2 18.3 C21.2 17.6, 21.6 16.3, 20.9 15.4" stroke="var(--accent-solid, #C88A16)" strokeWidth="1.55" />
    </svg>
  );
}
