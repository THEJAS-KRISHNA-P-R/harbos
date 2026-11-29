import React from 'react';
import { Fish, Shell, Waves } from 'lucide-react';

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

/** Retained as a lightweight no-op for shell compatibility without hidden SVG sprite bloat */
export const SpeciesGlyphSprite: React.FC = () => null;

const SHELLFISH_GLYPHS = new Set<KeralaSpeciesGlyphId>(['Chemmeen', 'Kanava']);
const DEMERSAL_GLYPHS = new Set<KeralaSpeciesGlyphId>(['Mandhal', 'Karimeen', 'Thirutha']);

export const SpeciesGlyph: React.FC<{
  code: string;
  size?: number;
  className?: string;
}> = ({ code, size = 18, className = '' }) => {
  const glyphId = resolveSpeciesGlyphId(code);
  const iconSize = Math.max(12, Math.round(size * 0.72));
  const boxSize = Math.max(size, 18);

  const IconComponent = SHELLFISH_GLYPHS.has(glyphId)
    ? Shell
    : DEMERSAL_GLYPHS.has(glyphId)
      ? Waves
      : Fish;

  return (
    <span
      style={{ width: boxSize, height: boxSize }}
      className={`inline-flex items-center justify-center rounded-full bg-[var(--brand-soft)] text-[var(--brand)] shrink-0 ${className}`}
      aria-hidden="true"
    >
      <IconComponent size={iconSize} strokeWidth={1.8} aria-hidden="true" />
    </span>
  );
};
