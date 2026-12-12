import React from 'react';

export const DawnHarbourHeroScene: React.FC<{ className?: string }> = ({
  className = '',
}) => (
  <svg
    data-testid="hero-scene"
    aria-hidden="true"
    viewBox="0 0 340 84"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={`w-full max-w-[340px] h-auto rounded-[var(--radius-card)] bg-[var(--bg-surface)] border border-[var(--border-hair)] shadow-[var(--shadow-subtle)] select-none ${className}`}
  >
    {/* Connecting step rail */}
    <line
      x1="56"
      y1="30"
      x2="284"
      y2="30"
      stroke="var(--border-strong)"
      strokeWidth="1.5"
      strokeDasharray="3 3"
    />
    {/* Step 1: Weigh */}
    <g transform="translate(46, 30)">
      <circle r="17" fill="var(--brand-soft)" />
      <path
        d="M-7 5h14M0-7v12M-6-3l12 0M-6-3l-2.5 5h5L-6-3ZM6-3l-2.5 5h5L6-3Z"
        stroke="var(--brand)"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <text
        x="0"
        y="34"
        textAnchor="middle"
        fill="var(--text-secondary)"
        fontSize="11"
        fontWeight="600"
        fontFamily="Inter, system-ui, sans-serif"
      >
        Weigh
      </text>
    </g>
    {/* Step 2: Inspect */}
    <g transform="translate(128, 30)">
      <circle r="17" fill="var(--brand-soft)" />
      <path
        d="M0-8l7 3v4.5c0 4.2-2.9 7.5-7 8.8-4.1-1.3-7-4.6-7-8.8V-5l7-3Z"
        stroke="var(--brand)"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      <path
        d="M-3 0.5l2 2 4-4.2"
        stroke="var(--brand)"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <text
        x="0"
        y="34"
        textAnchor="middle"
        fill="var(--text-secondary)"
        fontSize="11"
        fontWeight="600"
        fontFamily="Inter, system-ui, sans-serif"
      >
        Inspect
      </text>
    </g>
    {/* Step 3: Auction */}
    <g transform="translate(212, 30)">
      <circle r="17" fill="var(--brand-soft)" />
      <path
        d="M-5.5 6.5h11M-4.5-1.5l5-5 4 4-5 5-4-4ZM-1.5 1.5l5.5 5"
        stroke="var(--brand)"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <text
        x="0"
        y="34"
        textAnchor="middle"
        fill="var(--text-secondary)"
        fontSize="11"
        fontWeight="600"
        fontFamily="Inter, system-ui, sans-serif"
      >
        Auction
      </text>
    </g>
    {/* Step 4: Settle */}
    <g transform="translate(294, 30)">
      <circle r="17" fill="var(--brand-soft)" />
      <path
        d="M-7 6.5h14M-6 4h12M-4.5-1.5v5.5M0-1.5v5.5M4.5-1.5v5.5M-7-2.5L0-7l7 4.5H-7Z"
        stroke="var(--brand)"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <text
        x="0"
        y="34"
        textAnchor="middle"
        fill="var(--text-secondary)"
        fontSize="11"
        fontWeight="600"
        fontFamily="Inter, system-ui, sans-serif"
      >
        Settle
      </text>
    </g>
  </svg>
);
