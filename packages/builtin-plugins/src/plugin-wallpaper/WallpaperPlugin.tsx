import React from 'react'
import type { ThemeTokens } from '@superagent/shared'

export interface WallpaperProps {
  theme: ThemeTokens
  editMode: boolean
  style?: 'aurora' | 'mesh' | 'grid' | 'solid'
  showGridLines?: boolean
  intensity?: number
}

export const WallpaperPlugin: React.FC<WallpaperProps> = ({
  theme,
  editMode,
  style = 'aurora',
  showGridLines = true,
  intensity = 0.7,
}) => {
  const isPixel = theme.presetId === 'pixel-retro'
  const isLight = theme.presetId === 'glass-light'

  return (
    <div
      className="fixed inset-0 overflow-hidden pointer-events-none select-none"
      style={{
        background: theme['--desk-bg-wallpaper'],
        zIndex: 0,
      }}
    >
      {/* Aurora dynamic blobs */}
      {style === 'aurora' && !isPixel && (
        <>
          <div
            className="absolute -top-32 -left-24 w-[640px] h-[640px] rounded-full blur-[120px] transition-all duration-700"
            style={{
              background: theme['--desk-accent'],
              opacity: (isLight ? 0.25 : 0.22) * intensity,
            }}
          />
          <div
            className="absolute top-[28%] right-[-8%] w-[560px] h-[560px] rounded-full blur-[130px] transition-all duration-700"
            style={{
              background: theme.presetId === 'cyber-neon' ? '#22d3ee' : '#6366f1',
              opacity: (isLight ? 0.22 : 0.2) * intensity,
            }}
          />
          <div
            className="absolute bottom-[-16%] left-[32%] w-[620px] h-[420px] rounded-full blur-[140px] transition-all duration-700"
            style={{
              background: theme.presetId === 'cyber-neon' ? '#e879f9' : '#0ea5e9',
              opacity: 0.16 * intensity,
            }}
          />
        </>
      )}

      {/* Mesh accent pattern */}
      {style === 'mesh' && (
        <div
          className="absolute inset-0"
          style={{
            backgroundImage: `radial-gradient(circle at 18% 24%, ${theme['--desk-accent-soft']} 0%, transparent 45%), radial-gradient(circle at 82% 70%, rgba(167,139,250,0.18) 0%, transparent 50%)`,
          }}
        />
      )}

      {/* Subtle spatial grid overlay (brighter during Edit Mode) */}
      {(showGridLines || editMode) && (
        <div
          className="absolute inset-0 transition-opacity duration-200"
          style={{
            opacity: editMode ? 0.42 : isPixel ? 0.18 : 0.12,
            backgroundImage: `linear-gradient(to right, ${editMode ? theme['--desk-border-active'] : theme['--desk-border']} 1px, transparent 1px), linear-gradient(to bottom, ${editMode ? theme['--desk-border-active'] : theme['--desk-border']} 1px, transparent 1px)`,
            backgroundSize: isPixel ? '24px 24px' : '48px 48px',
          }}
        />
      )}

      {/* Pixel scanline gloss */}
      {isPixel && (
        <div
          className="absolute inset-0"
          style={{
            backgroundImage:
              'repeating-linear-gradient(0deg, rgba(255,255,255,0.03) 0px, rgba(255,255,255,0.03) 1px, transparent 1px, transparent 3px)',
          }}
        />
      )}
    </div>
  )
}
