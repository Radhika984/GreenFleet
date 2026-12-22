import type { ReactNode } from 'react';

/**
 * A chart's y-axis labels kept in view while the chart scrolls sideways on a phone (visual review,
 * 22 Dec 2026: the Incident chart opened on the detection with its 50° label scrolled away). It
 * repeats the chart's own labels over the chart's own ground, at the chart's scale; hidden on wider
 * screens, where the chart does not scroll. Place it first in a `.gf-pin-wrap` next to the chart's svg.
 */
export function PinnedAxis({ viewH, width = 34, ground, children }: { viewH: number; width?: number; ground: string; children: ReactNode }) {
  return (
    <div className="gf-pin-y" aria-hidden="true">
      <svg viewBox={`0 0 ${width} ${viewH}`} preserveAspectRatio="xMinYMin meet">
        <rect width={width} height={viewH} fill={ground} />
        {children}
      </svg>
    </div>
  );
}
