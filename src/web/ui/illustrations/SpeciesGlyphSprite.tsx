import React from 'react';

export type KeralaSpeciesGlyphId =
  | 'Mathi'
  | 'Ayala'
  | 'Neymeen'
  | 'Choora'
  | 'Kozhuva'
  | 'Karimeen'
  | 'Chemmeen'
  | 'Kanava'
  | 'Thirutha'
  | 'Aavoli'
  | 'Mandhal'
  | 'Kilimeen'
  | 'GenericFish';

export function resolveSpeciesGlyphId(codeOrName: string): KeralaSpeciesGlyphId {
  const key = codeOrName.toUpperCase();
  if (key.includes('SARD') || key.includes('MATHI')) return 'Mathi';
  if (key.includes('MACK') || key.includes('AYALA')) return 'Ayala';
  if (key.includes('SEER') || key.includes('NEYMEEN')) return 'Neymeen';
  if (key.includes('TUNA') || key.includes('CHOORA')) return 'Choora';
  if (key.includes('ANCH') || key.includes('KOZHUVA')) return 'Kozhuva';
  if (key.includes('PEARL') || key.includes('KARIMEEN')) return 'Karimeen';
  if (key.includes('PRAWN') || key.includes('SHRM') || key.includes('CHEMMEEN')) return 'Chemmeen';
  if (key.includes('SQUID') || key.includes('KANAVA')) return 'Kanava';
  if (key.includes('MULL') || key.includes('THIRUTHA')) return 'Thirutha';
  if (key.includes('POMF') || key.includes('AAVOLI')) return 'Aavoli';
  if (key.includes('SOLE') || key.includes('MANDHAL')) return 'Mandhal';
  if (key.includes('PINK') || key.includes('PERCH') || key.includes('KILIMEEN')) return 'Kilimeen';
  return 'GenericFish';
}

const ALL_SPECIES_GLYPH_IDS: ReadonlyArray<KeralaSpeciesGlyphId> = [
  'Mathi',
  'Ayala',
  'Neymeen',
  'Choora',
  'Kozhuva',
  'Karimeen',
  'Chemmeen',
  'Kanava',
  'Thirutha',
  'Aavoli',
  'Mandhal',
  'Kilimeen',
  'GenericFish',
];

const SHELLFISH_GLYPHS = new Set<KeralaSpeciesGlyphId>(['Chemmeen', 'Kanava']);
const DEMERSAL_GLYPHS = new Set<KeralaSpeciesGlyphId>(['Mandhal', 'Karimeen', 'Thirutha']);

/** Lightweight inline SVG symbol sprite for all 13 Kerala catch species */
export const SpeciesGlyphSprite: React.FC = () => (
  <svg
    aria-hidden="true"
    width="0"
    height="0"
    className="absolute w-0 h-0 overflow-hidden pointer-events-none"
  >
    <defs>
      {ALL_SPECIES_GLYPH_IDS.map((id) => (
        <symbol key={id} id={`species-${id}`} viewBox="0 0 24 24">
          {SHELLFISH_GLYPHS.has(id) ? (
            <path
              d="M19 11a7 7 0 1 1-7-7c4.5 0 8 3 8 7.5 0 3.5-2.5 6.5-6 6.5-2.5 0-4.5-1.5-4.5-3.8 0-1.8 1.2-3.2 3-3.2 1.2 0 2.2.8 2.2 2"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          ) : DEMERSAL_GLYPHS.has(id) ? (
            <path
              d="M2 12c2.5-4.5 6.5-6.5 11.5-5.5 2.5.5 4.5 2.3 6 4.5l2.5-2.5v7l-2.5-2.5c-1.5 2.2-3.5 4-6 4.5C8.5 18.5 4.5 16.5 2 12Zm6-1h.01"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          ) : (
            <path
              d="M2 12s3.5-6 10-6c3.5 0 6.5 2.2 8 4.5L22 8v8l-2-2.5c-1.5 2.3-4.5 4.5-8 4.5-6.5 0-10-6-10-6Zm5.5-.5h.01"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}
        </symbol>
      ))}
    </defs>
  </svg>
);

export const SpeciesGlyph: React.FC<{
  code: string;
  size?: number;
  className?: string;
}> = ({ code, size = 18, className = '' }) => {
  const glyphId = resolveSpeciesGlyphId(code);
  const iconSize = Math.max(12, Math.round(size * 0.72));
  const boxSize = Math.max(size, 18);

  return (
    <span
      style={{ width: boxSize, height: boxSize }}
      className={`inline-flex items-center justify-center rounded-full bg-[var(--brand-soft)] text-[var(--brand)] shrink-0 ${className}`}
      aria-hidden="true"
    >
      <svg width={iconSize} height={iconSize} aria-hidden="true">
        <use href={`#species-${glyphId}`} />
      </svg>
    </span>
  );
};
