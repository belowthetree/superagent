import React from 'react'
import type { ThemeTokens } from '@superagent/shared'

export interface WallpaperProps {
  theme: ThemeTokens
  editMode: boolean
  style?: 'aurora' | 'mesh' | 'grid' | 'solid'
  showGridLines?: boolean
  intensity?: number
  /**
   * Slow transform-only drift of the aurora blobs.
   * Every blurred panel on the desktop re-blurs while the wallpaper moves, so turn it
   * off on weak GPUs. Automatically disabled when the OS asks for reduced motion.
   */
  motion?: boolean
}

export const WallpaperPlugin: React.FC<WallpaperProps> = ({
  theme,
  editMode,
  style = 'aurora',
  showGridLines = true,
  intensity = 0.7,
  motion = true,
}) => {
  const isLight = theme.presetId === 'glass-light'
  const drift = (variant: 'a' | 'b' | 'c') =>
    motion ? `desk-aurora-blob desk-aurora-blob-${variant}` : ''

  // Dark: macOS system colors (blue, indigo, purple). Light: strictly monochrome, so the
  // blobs are white / grey — never the accent, which is near-black in that preset.
  const blobs = isLight
    ? { a: '#ffffff', b: '#c7c7cc', c: '#aeaeb2' }
    : { a: theme['--desk-accent'], b: '#5e5ce6', c: '#bf5af2' }
  const meshSecondary = isLight ? 'rgba(0, 0, 0, 0.05)' : 'rgba(191, 90, 242, 0.16)'

  return (
    <div
      className="fixed inset-0 overflow-hidden pointer-events-none select-none"
      style={{
        background: theme['--desk-bg-wallpaper'],
        zIndex: 0,
      }}
    >
      {/* Aurora blobs: accent + indigo + purple (dark) / white + greys (light). */}
      {style === 'aurora' && (
        <>
          <div
            className={`absolute -top-32 -left-24 w-[640px] h-[640px] rounded-full blur-[120px] ${drift('a')}`}
            style={{
              background: blobs.a,
              opacity: (isLight ? 0.3 : 0.26) * intensity,
            }}
          />
          <div
            className={`absolute top-[28%] right-[-8%] w-[560px] h-[560px] rounded-full blur-[130px] ${drift('b')}`}
            style={{
              background: blobs.b,
              opacity: (isLight ? 0.26 : 0.24) * intensity,
            }}
          />
          <div
            className={`absolute bottom-[-16%] left-[32%] w-[620px] h-[420px] rounded-full blur-[140px] ${drift('c')}`}
            style={{
              background: blobs.c,
              opacity: (isLight ? 0.22 : 0.2) * intensity,
            }}
          />
        </>
      )}

      {/* Mesh accent pattern */}
      {style === 'mesh' && (
        <div
          className="absolute inset-0"
          style={{
            backgroundImage: `radial-gradient(circle at 18% 24%, ${theme['--desk-accent-soft']} 0%, transparent 45%), radial-gradient(circle at 82% 70%, ${meshSecondary} 0%, transparent 50%)`,
          }}
        />
      )}

      {/* Spatial grid: barely there normally, visible while arranging widgets in Edit Mode */}
      {(showGridLines || editMode) && (
        <div
          className="absolute inset-0"
          style={{
            opacity: editMode ? 0.32 : 0.07,
            backgroundImage: `linear-gradient(to right, ${editMode ? theme['--desk-border-active'] : theme['--desk-border']} 1px, transparent 1px), linear-gradient(to bottom, ${editMode ? theme['--desk-border-active'] : theme['--desk-border']} 1px, transparent 1px)`,
            backgroundSize: '48px 48px',
            transition: 'opacity var(--desk-duration-base) var(--desk-ease-out)',
          }}
        />
      )}
    </div>
  )
}
