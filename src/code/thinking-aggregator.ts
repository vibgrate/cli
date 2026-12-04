/**
 * Fold a burst of reasoning deltas into one live-updating thinking pause.
 *
 * Hosts following HOST_UI.md render one expandable "Thinking…" line per pause.
 * Tool work and assistant prose close the pause (`final: true`); telemetry
 * (usage, step, activity, metrics) leaves it open so ACP thought chunks that
 * arrive around those frames stay one block.
 *
 * `text` on each snapshot is the delta since the last emit (v5 hosts that
 * concatenate keep working). `fullText` is the whole pause. `group` is a
 * stable 1-based id; hosts update the line with that id in place.
 *
 * Pure: no clock, no I/O.
 */

export interface ThinkingSnapshot {
  /** Stable per-turn pause id (1-based). Hosts update the line with this id in place. */
  group: number;
  /** True on the frame that closes the pause (prose, tools, or the turn ended). */
  final: boolean;
  /** Delta since the last emit — empty on a seal with nothing unsent. */
  text: string;
  /** Full accumulated trace for this pause. */
  fullText: string;
}

/** Agent-event types that close a live thinking pause. Telemetry is omitted on purpose. */
export const THINKING_SEAL_TYPES = new Set([
  'assistant',
  'token',
  'tool-call',
  'tool-result',
  'command-start',
  'command-output',
  'command-end',
  'injected',
  'verify',
  'failure-capsule',
  'ladder',
]);

export class ThinkingAggregator {
  private group = 0;
  private open = false;
  private full = '';
  private unsent = '';

  /** Number of pauses opened this turn. */
  get groups(): number {
    return this.group;
  }

  /** True while a pause is accumulating. */
  get isOpen(): boolean {
    return this.open;
  }

  observe(delta: string): ThinkingSnapshot | null {
    if (!delta) return null;
    if (!this.open) {
      this.group++;
      this.open = true;
      this.full = '';
      this.unsent = '';
    }
    this.full += delta;
    this.unsent += delta;
    const text = this.unsent;
    this.unsent = '';
    return { group: this.group, final: false, text, fullText: this.full };
  }

  /**
   * Close the open pause. Returns a final frame (possibly with leftover text),
   * or null when nothing is open.
   */
  seal(): ThinkingSnapshot | null {
    if (!this.open) return null;
    const text = this.unsent;
    this.unsent = '';
    this.open = false;
    return { group: this.group, final: true, text, fullText: this.full };
  }
}
