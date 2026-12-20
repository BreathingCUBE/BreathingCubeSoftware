/**
 * Black and white, zen. The only colour on screen is the cube's own light.
 * Grey shades are chosen to stay readable on black (muted ≈ 6:1, faint for hints only).
 */
export const colors = {
  bg: '#000000',
  text: '#FFFFFF',
  soft: '#BDBDBD',
  muted: '#8C8C8C',
  faint: '#5C5C5C',
  line: '#1F1F1F',
  border: '#2E2E2E',
  border2: '#3A3A3A',
  danger: '#FF6B6B',
};

export const type = {
  label: { color: colors.muted, fontSize: 11, letterSpacing: 1.6, textTransform: 'uppercase' as const },
};
