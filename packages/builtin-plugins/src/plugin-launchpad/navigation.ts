export const LAUNCHPAD_APPS_PER_PAGE = 28

export type LaunchpadNavDirection = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown'

export interface LaunchpadGridNavInput {
  page: number
  pageCount: number
  selectedIndex: number
  totalItems: number
  cols: number
  appsPerPage?: number
  direction: LaunchpadNavDirection
}

export interface LaunchpadGridNavResult {
  page: number
  selectedIndex: number
}

export function getLaunchpadPageItemCount(
  totalItems: number,
  page: number,
  appsPerPage = LAUNCHPAD_APPS_PER_PAGE
): number {
  if (totalItems <= 0 || page < 0) return 0
  const start = page * appsPerPage
  return Math.max(0, Math.min(appsPerPage, totalItems - start))
}

export function resolveLaunchpadColsFromWidth(viewportWidth: number): number {
  if (viewportWidth >= 768) return 7
  if (viewportWidth >= 640) return 5
  return 4
}

export function stepLaunchpadGridNavigation(input: LaunchpadGridNavInput): LaunchpadGridNavResult {
  const appsPerPage = Math.max(1, Math.floor(input.appsPerPage ?? LAUNCHPAD_APPS_PER_PAGE))
  const cols = Math.max(1, Math.floor(input.cols))
  const pageCount = Math.max(1, Math.floor(input.pageCount))
  const page = Math.max(0, Math.min(pageCount - 1, Math.floor(input.page)))
  const currentCount = getLaunchpadPageItemCount(input.totalItems, page, appsPerPage)
  if (currentCount <= 0) return { page: 0, selectedIndex: 0 }

  const idx = Math.max(0, Math.min(currentCount - 1, Math.floor(input.selectedIndex)))
  const row = Math.floor(idx / cols)
  const col = idx % cols
  const lastRow = Math.floor((currentCount - 1) / cols)

  switch (input.direction) {
    case 'ArrowRight': {
      if (col < cols - 1 && idx + 1 < currentCount) {
        return { page, selectedIndex: idx + 1 }
      }
      if (page < pageCount - 1) {
        const nextPage = page + 1
        const nextCount = getLaunchpadPageItemCount(input.totalItems, nextPage, appsPerPage)
        if (nextCount > 0) {
          const nextLastRow = Math.floor((nextCount - 1) / cols)
          const targetRow = Math.min(row, nextLastRow)
          return { page: nextPage, selectedIndex: targetRow * cols }
        }
      }
      return { page, selectedIndex: idx }
    }
    case 'ArrowLeft': {
      if (col > 0) {
        return { page, selectedIndex: idx - 1 }
      }
      if (page > 0) {
        const prevPage = page - 1
        const prevCount = getLaunchpadPageItemCount(input.totalItems, prevPage, appsPerPage)
        if (prevCount > 0) {
          const prevLastRow = Math.floor((prevCount - 1) / cols)
          const targetRow = Math.min(row, prevLastRow)
          return {
            page: prevPage,
            selectedIndex: Math.min(prevCount - 1, targetRow * cols + (cols - 1)),
          }
        }
      }
      return { page, selectedIndex: idx }
    }
    case 'ArrowDown': {
      if (idx + cols < currentCount) {
        return { page, selectedIndex: idx + cols }
      }
      if (row < lastRow) {
        return { page, selectedIndex: currentCount - 1 }
      }
      if (page < pageCount - 1) {
        const nextPage = page + 1
        const nextCount = getLaunchpadPageItemCount(input.totalItems, nextPage, appsPerPage)
        if (nextCount > 0) {
          return { page: nextPage, selectedIndex: Math.min(nextCount - 1, col) }
        }
      }
      return { page, selectedIndex: idx }
    }
    case 'ArrowUp': {
      if (idx - cols >= 0) {
        return { page, selectedIndex: idx - cols }
      }
      if (page > 0) {
        const prevPage = page - 1
        const prevCount = getLaunchpadPageItemCount(input.totalItems, prevPage, appsPerPage)
        if (prevCount > 0) {
          const prevLastRow = Math.floor((prevCount - 1) / cols)
          const candidate = prevLastRow * cols + col
          if (candidate < prevCount) {
            return { page: prevPage, selectedIndex: candidate }
          }
          if (prevLastRow > 0) {
            return { page: prevPage, selectedIndex: (prevLastRow - 1) * cols + col }
          }
          return { page: prevPage, selectedIndex: prevCount - 1 }
        }
      }
      return { page, selectedIndex: idx }
    }
  }
}
