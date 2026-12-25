import { describe, expect, it } from 'vitest'
import {
  getLaunchpadPageItemCount,
  resolveLaunchpadColsFromWidth,
  stepLaunchpadGridNavigation,
} from '../packages/builtin-plugins/src/plugin-launchpad/navigation'

describe('Launchpad grid navigation', () => {
  it('resolves responsive column counts matching Tailwind breakpoints', () => {
    expect(resolveLaunchpadColsFromWidth(480)).toBe(4)
    expect(resolveLaunchpadColsFromWidth(639)).toBe(4)
    expect(resolveLaunchpadColsFromWidth(640)).toBe(5)
    expect(resolveLaunchpadColsFromWidth(767)).toBe(5)
    expect(resolveLaunchpadColsFromWidth(768)).toBe(7)
    expect(resolveLaunchpadColsFromWidth(1440)).toBe(7)
  })

  it('computes page item counts safely', () => {
    expect(getLaunchpadPageItemCount(0, 0)).toBe(0)
    expect(getLaunchpadPageItemCount(60, -1)).toBe(0)
    expect(getLaunchpadPageItemCount(60, 0)).toBe(28)
    expect(getLaunchpadPageItemCount(60, 1)).toBe(28)
    expect(getLaunchpadPageItemCount(60, 2)).toBe(4)
    expect(getLaunchpadPageItemCount(60, 3)).toBe(0)
  })

  it('moves inside the current page for interior cells', () => {
    const base = { page: 0, pageCount: 3, totalItems: 65, cols: 7, appsPerPage: 28 }
    expect(stepLaunchpadGridNavigation({ ...base, selectedIndex: 8, direction: 'ArrowRight' })).toEqual({
      page: 0,
      selectedIndex: 9,
    })
    expect(stepLaunchpadGridNavigation({ ...base, selectedIndex: 8, direction: 'ArrowLeft' })).toEqual({
      page: 0,
      selectedIndex: 7,
    })
    expect(stepLaunchpadGridNavigation({ ...base, selectedIndex: 8, direction: 'ArrowDown' })).toEqual({
      page: 0,
      selectedIndex: 15,
    })
    expect(stepLaunchpadGridNavigation({ ...base, selectedIndex: 8, direction: 'ArrowUp' })).toEqual({
      page: 0,
      selectedIndex: 1,
    })
  })

  it('flips to next page on ArrowRight at right edge and clamps row on shorter final page', () => {
    expect(
      stepLaunchpadGridNavigation({
        page: 0,
        pageCount: 3,
        selectedIndex: 13,
        totalItems: 65,
        cols: 7,
        appsPerPage: 28,
        direction: 'ArrowRight',
      })
    ).toEqual({ page: 1, selectedIndex: 7 })

    // Page 2 has only 9 items (rows 0..1), so row 3 col 6 on page 1 clamps to row 1 col 0 (index 7)
    expect(
      stepLaunchpadGridNavigation({
        page: 1,
        pageCount: 3,
        selectedIndex: 27,
        totalItems: 65,
        cols: 7,
        appsPerPage: 28,
        direction: 'ArrowRight',
      })
    ).toEqual({ page: 2, selectedIndex: 7 })

    // Final item on final page stays in place
    expect(
      stepLaunchpadGridNavigation({
        page: 2,
        pageCount: 3,
        selectedIndex: 8,
        totalItems: 65,
        cols: 7,
        appsPerPage: 28,
        direction: 'ArrowRight',
      })
    ).toEqual({ page: 2, selectedIndex: 8 })
  })

  it('flips to previous page on ArrowLeft at left edge and stays at page 0 left edge', () => {
    expect(
      stepLaunchpadGridNavigation({
        page: 1,
        pageCount: 3,
        selectedIndex: 14,
        totalItems: 65,
        cols: 7,
        appsPerPage: 28,
        direction: 'ArrowLeft',
      })
    ).toEqual({ page: 0, selectedIndex: 20 })

    expect(
      stepLaunchpadGridNavigation({
        page: 0,
        pageCount: 3,
        selectedIndex: 7,
        totalItems: 65,
        cols: 7,
        appsPerPage: 28,
        direction: 'ArrowLeft',
      })
    ).toEqual({ page: 0, selectedIndex: 7 })
  })

  it('flips pages on ArrowDown at bottom edge including partial rows in 5-col layout', () => {
    // 7-col full page bottom row col 5 -> page 1 top row col 5
    expect(
      stepLaunchpadGridNavigation({
        page: 0,
        pageCount: 3,
        selectedIndex: 26,
        totalItems: 65,
        cols: 7,
        appsPerPage: 28,
        direction: 'ArrowDown',
      })
    ).toEqual({ page: 1, selectedIndex: 5 })

    // Shorter final page (total 59 -> page 2 has 3 items): col 5 clamps to index 2
    expect(
      stepLaunchpadGridNavigation({
        page: 1,
        pageCount: 3,
        selectedIndex: 26,
        totalItems: 59,
        cols: 7,
        appsPerPage: 28,
        direction: 'ArrowDown',
      })
    ).toEqual({ page: 2, selectedIndex: 2 })

    // 5-col layout with 28 items: row 4 col 4 (index 24) moves down to last item 27 before flipping
    expect(
      stepLaunchpadGridNavigation({
        page: 0,
        pageCount: 2,
        selectedIndex: 24,
        totalItems: 40,
        cols: 5,
        appsPerPage: 28,
        direction: 'ArrowDown',
      })
    ).toEqual({ page: 0, selectedIndex: 27 })

    // Last row of 5-col page flips to next page same column
    expect(
      stepLaunchpadGridNavigation({
        page: 0,
        pageCount: 2,
        selectedIndex: 27,
        totalItems: 40,
        cols: 5,
        appsPerPage: 28,
        direction: 'ArrowDown',
      })
    ).toEqual({ page: 1, selectedIndex: 2 })

    // Bottom edge of final page stays put
    expect(
      stepLaunchpadGridNavigation({
        page: 1,
        pageCount: 2,
        selectedIndex: 10,
        totalItems: 40,
        cols: 5,
        appsPerPage: 28,
        direction: 'ArrowDown',
      })
    ).toEqual({ page: 1, selectedIndex: 10 })
  })

  it('flips pages on ArrowUp at top edge and avoids missing slots in partial previous rows', () => {
    // 7-col full previous page: row 0 col 3 -> page 0 row 3 col 3 (index 24)
    expect(
      stepLaunchpadGridNavigation({
        page: 1,
        pageCount: 3,
        selectedIndex: 3,
        totalItems: 65,
        cols: 7,
        appsPerPage: 28,
        direction: 'ArrowUp',
      })
    ).toEqual({ page: 0, selectedIndex: 24 })

    // 5-col previous page with 28 items (last row only cols 0..2): row 0 col 4 lands on row 4 col 4 (index 24)
    expect(
      stepLaunchpadGridNavigation({
        page: 1,
        pageCount: 2,
        selectedIndex: 4,
        totalItems: 40,
        cols: 5,
        appsPerPage: 28,
        direction: 'ArrowUp',
      })
    ).toEqual({ page: 0, selectedIndex: 24 })

    // Top edge of page 0 stays put
    expect(
      stepLaunchpadGridNavigation({
        page: 0,
        pageCount: 2,
        selectedIndex: 2,
        totalItems: 40,
        cols: 5,
        appsPerPage: 28,
        direction: 'ArrowUp',
      })
    ).toEqual({ page: 0, selectedIndex: 2 })
  })

  it('handles empty list, single page, and out-of-bounds indices safely', () => {
    expect(
      stepLaunchpadGridNavigation({
        page: 0,
        pageCount: 1,
        selectedIndex: 0,
        totalItems: 0,
        cols: 7,
        direction: 'ArrowRight',
      })
    ).toEqual({ page: 0, selectedIndex: 0 })

    expect(
      stepLaunchpadGridNavigation({
        page: 5,
        pageCount: 1,
        selectedIndex: 99,
        totalItems: 10,
        cols: 7,
        direction: 'ArrowRight',
      })
    ).toEqual({ page: 0, selectedIndex: 9 })
  })
})
