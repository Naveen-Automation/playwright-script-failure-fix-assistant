/**
 * The case book: holds one CaseFile per failing test for this session.
 * Re-scans of the same unchanged failure keep accumulated work
 * (diagnosis, plan, drafts); a changed error resets the case.
 * Pure module.
 */
import { CaseFile, Failure } from '../types';

export class CaseBook {
  private cases = new Map<string, CaseFile>();
  private activeId: string | null = null;

  /** Ingest failures from a scan. Returns ids that are new to this session. */
  ingest(failures: Failure[]): string[] {
    const fresh: string[] = [];
    for (const f of failures) {
      const existing = this.cases.get(f.id);
      if (existing && existing.failure.errorMessage === f.errorMessage) {
        existing.failure = f; // refresh attachments/timestamps, keep the work
      } else {
        if (!existing) fresh.push(f.id);
        this.cases.set(f.id, { failure: f });
      }
    }
    if (!this.activeId || !this.cases.has(this.activeId)) {
      this.activeId = failures[0]?.id ?? this.first()?.failure.id ?? null;
    }
    return fresh;
  }

  get(id: string): CaseFile | undefined {
    return this.cases.get(id);
  }

  active(): CaseFile | null {
    return this.activeId ? this.cases.get(this.activeId) ?? null : null;
  }

  setActive(id: string): CaseFile | null {
    if (this.cases.has(id)) this.activeId = id;
    return this.active();
  }

  update(id: string, patch: Partial<CaseFile>): CaseFile | undefined {
    const c = this.cases.get(id);
    if (!c) return undefined;
    Object.assign(c, patch);
    return c;
  }

  list(): Array<{ id: string; title: string }> {
    return [...this.cases.values()].map(c => ({ id: c.failure.id, title: c.failure.title }));
  }

  private first(): CaseFile | undefined {
    return this.cases.values().next().value;
  }

  clear(): void {
    this.cases.clear();
    this.activeId = null;
  }
}
