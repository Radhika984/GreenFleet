/** The switch track and knob: 36 × 22 on Charging (16), 40 × 24 on Settings (20). */
export function Track({ on, large = false }: { on: boolean; large?: boolean }) {
  const [w, h, k] = large ? [40, 24, 18] : [36, 22, 16];
  return (
    <span style={{ width: w, height: h, flex: 'none', borderRadius: 999, position: 'relative', display: 'inline-block', transition: 'background .2s', background: on ? '#2347E6' : '#C9C4B8' }}>
      <span style={{ position: 'absolute', top: 3, width: k, height: k, borderRadius: '50%', background: '#FFFFFF', transition: 'left .2s', left: on ? w - k - 3 : 3 }} />
    </span>
  );
}
