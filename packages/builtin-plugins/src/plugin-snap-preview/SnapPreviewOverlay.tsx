import React from 'react'
import type { SnapPreviewState } from '@superagent/shared'
import { useI18n } from '../i18n'

export const SnapPreviewOverlay: React.FC<{ state: SnapPreviewState }> = ({ state }) => {
  const { l } = useI18n()
  if (!state.active || state.zones.length === 0) return null

  return (
    <div className="fixed inset-0 pointer-events-none select-none desk-enter-fade">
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
              background: hovered ? 'var(--desk-accent-soft)' : 'var(--desk-scrim)',
              border: hovered
                ? '2px solid var(--desk-accent)'
                : '1px dashed var(--desk-border-strong)',
              boxShadow: hovered
                ? '0 0 0 3px color-mix(in srgb, var(--desk-accent) 24%, transparent)'
                : 'none',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
              transition:
                'background-color var(--desk-duration-fast) var(--desk-ease-out), border-color var(--desk-duration-fast) var(--desk-ease-out), box-shadow var(--desk-duration-fast) var(--desk-ease-out)',
            }}
          >
            <span
              className="text-[13px] font-semibold px-3 py-1 rounded-full"
              style={{
                background: hovered ? 'var(--desk-accent)' : 'var(--desk-bg-surface-strong)',
                color: hovered ? 'var(--desk-text-on-accent)' : 'var(--desk-text-primary)',
                border: hovered ? '1px solid transparent' : '1px solid var(--desk-border)',
                boxShadow: 'var(--desk-shadow-1)',
              }}
            >
              {zone.label}
            </span>
            {hovered && state.draggedTitle && (
              <span
                className="text-[11px] max-w-[80%] truncate px-2 py-0.5 rounded-full"
                style={{
                  background: 'var(--desk-bg-surface-strong)',
                  color: 'var(--desk-text-primary)',
                  border: '1px solid var(--desk-border)',
                  boxShadow: 'var(--desk-shadow-1)',
                }}
              >
                {l('松手吸附：{title}', 'Release to snap: {title}', { title: state.draggedTitle })}
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
}
