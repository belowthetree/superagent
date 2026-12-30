import type {
  RemoteDirectoryDelta,
  RemoteDirectorySnapshot,
} from '@superagent/remote-protocol'

export type DirectoryListener = (snapshot: RemoteDirectorySnapshot | null) => void

export class DirectoryStore {
  private snapshot: RemoteDirectorySnapshot | null = null
  private readonly listeners = new Set<DirectoryListener>()

  getSnapshot(): RemoteDirectorySnapshot | null {
    return this.snapshot
  }

  getRevision(): number {
    return this.snapshot?.revision ?? 0
  }

  applySnapshot(snapshot: RemoteDirectorySnapshot): void {
    this.snapshot = snapshot
    this.emit()
  }

  /**
   * Applies an incremental directory delta.
   * Returns `{ needsResync: true }` if a revision gap is detected.
   */
  applyDelta(delta: RemoteDirectoryDelta): { applied: boolean; needsResync: boolean } {
    if (!this.snapshot) {
      this.snapshot = delta.snapshot
      this.emit()
      return { applied: true, needsResync: false }
    }
    if (delta.revision <= this.snapshot.revision) {
      return { applied: false, needsResync: false }
    }
    if (delta.baseRevision !== this.snapshot.revision) {
      return { applied: false, needsResync: true }
    }
    this.snapshot = delta.snapshot
    this.emit()
    return { applied: true, needsResync: false }
  }

  clear(): void {
    this.snapshot = null
    this.emit()
  }

  subscribe(listener: DirectoryListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(): void {
    for (const fn of this.listeners) {
      try {
        fn(this.snapshot)
      } catch {
        // isolate listener error
      }
    }
  }
}
