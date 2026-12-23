import React from 'react'
import type { SnapPreviewState } from '@superagent/shared'

export const SnapPreviewOverlay: React.FC<{ state: SnapPreviewState }> = ({ state }) => {
  if (!state.active || state.zones.length === 0) return null

  return (
    <div className="fixed inset-0 pointer-events-none select-none">
      {state.zones.map((zone, idx) => {
        const hovered = idx === state.hoveredIndex
        return (
          <div
            key={zone.id}
            style={{
              position: 'fixed',
              left: zone.rect.x,
              top: zone.rect.y,
              width: zone.rect.w,
              height: zone.rect.h,
              borderRadius: 'var(--desk-radius)',
              background: hovered ? 'var(--desk-accent-soft)' : 'rgba(15, 23, 42, 0.22)',
              border: hovered
                ? '2px solid var(--desk-accent)'
                : '1.5px dashed var(--desk-border)',
              backdropFilter: hovered ? 'blur(10px)' : 'blur(2px)',
              boxShadow: hovered ? '0 0 28px var(--desk-accent-soft)' : 'none',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
              transition: 'background 0.1s, border-color 0.1s, box-shadow 0.1s',
            }}
          >
            <span
              className="text-sm font-semibold px-3 py-1 rounded-full"
              style={{
                background: hovered ? 'var(--desk-accent)' : 'rgba(2, 6, 23, 0.45)',
                color: hovered ? '#08101e' : 'var(--desk-text-primary)',
              }}
            >
              {zone.label}
            </span>
            {hovered && state.draggedTitle && (
              <span
                className="text-[11px] max-w-[80%] truncate px-2 py-0.5 rounded bg-black/40"
                style={{ color: 'var(--desk-text-primary)' }}
              >
                松手吸附：{state.draggedTitle}
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
}
