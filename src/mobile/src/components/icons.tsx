/**
 * Small line icons drawn with plain Views (no SVG library, so no extra
 * native module to build).
 */

import { View } from 'react-native';

import { colors } from '@/theme';

/** Thin chevron pointing up or down. */
export function Chevron({ direction, color = colors.faint, size = 10 }: {
  direction: 'up' | 'down';
  color?: string;
  size?: number;
}) {
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRightWidth: 1.5,
        borderBottomWidth: 1.5,
        borderColor: color,
        transform: [{ translateY: direction === 'down' ? -size / 4 : size / 4 }, { rotate: direction === 'down' ? '45deg' : '-135deg' }],
      }}
    />
  );
}

/** Check mark (an L rotated 45°). */
export function Check({ color = colors.text, size = 12, weight = 2 }: { color?: string; size?: number; weight?: number }) {
  return (
    <View
      style={{
        width: size * 0.5,
        height: size,
        borderRightWidth: weight,
        borderBottomWidth: weight,
        borderColor: color,
        transform: [{ translateY: -size * 0.12 }, { rotate: '45deg' }],
      }}
    />
  );
}

export function Plus({ color = colors.muted, size = 26 }: { color?: string; size?: number }) {
  return (
    <View style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
      <View style={{ position: 'absolute', width: size, height: 1.2, backgroundColor: color }} />
      <View style={{ position: 'absolute', width: 1.2, height: size, backgroundColor: color }} />
    </View>
  );
}

/** Small lightning bolt (charging), from two triangles. */
export function Bolt({ color = colors.muted }: { color?: string }) {
  const tri = (dir: 'down' | 'up') => ({
    width: 0, height: 0, borderLeftWidth: 3, borderRightWidth: 3,
    borderLeftColor: 'transparent', borderRightColor: 'transparent',
    ...(dir === 'down' ? { borderTopWidth: 7, borderTopColor: color } : { borderBottomWidth: 7, borderBottomColor: color }),
  });
  return (
    <View style={{ width: 8, height: 12 }}>
      <View style={[tri('down'), { position: 'absolute', left: 2, top: 0, transform: [{ skewX: '-20deg' }] }]} />
      <View style={[tri('up'), { position: 'absolute', left: 0, top: 5, transform: [{ skewX: '-20deg' }] }]} />
    </View>
  );
}

/** Battery outline with a fill for 0..100 percent. */
export function Battery({ percent, color = colors.muted }: { percent: number; color?: string }) {
  const p = Math.max(0, Math.min(100, percent));
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center' }}>
      <View style={{ width: 22, height: 11, borderRadius: 3, borderWidth: 1.2, borderColor: color, padding: 1.5 }}>
        <View style={{ width: `${p}%`, height: '100%', borderRadius: 1.5, backgroundColor: color }} />
      </View>
      <View style={{ width: 2, height: 4, marginLeft: 1, borderRadius: 1, backgroundColor: color }} />
    </View>
  );
}
