import { describe, it, expect } from 'vitest';
import { ThinkingAggregator, THINKING_SEAL_TYPES } from './thinking-aggregator.js';

describe('ThinkingAggregator', () => {
  it('folds consecutive deltas into one group with accumulating fullText', () => {
    const agg = new ThinkingAggregator();
    expect(agg.observe('hmm')).toMatchObject({ group: 1, final: false, text: 'hmm', fullText: 'hmm' });
    expect(agg.observe(' still')).toMatchObject({ group: 1, final: false, text: ' still', fullText: 'hmm still' });
    expect(agg.seal()).toMatchObject({ group: 1, final: true, text: '', fullText: 'hmm still' });
    expect(agg.groups).toBe(1);
    expect(agg.isOpen).toBe(false);
  });

  it('seal with nothing open is null; empty deltas are ignored', () => {
    const agg = new ThinkingAggregator();
    expect(agg.observe('')).toBeNull();
    expect(agg.seal()).toBeNull();
    expect(agg.groups).toBe(0);
  });

  it('a seal then more thought opens group 2 (a new pause after tools/prose)', () => {
    const agg = new ThinkingAggregator();
    agg.observe('first');
    expect(agg.seal()?.group).toBe(1);
    expect(agg.observe('second')).toMatchObject({ group: 2, final: false, fullText: 'second' });
    expect(agg.groups).toBe(2);
  });

  it('telemetry types are not seal triggers', () => {
    for (const t of ['usage', 'metrics', 'step', 'activity', 'progress', 'notice', 'change', 'thinking']) {
      expect(THINKING_SEAL_TYPES.has(t)).toBe(false);
    }
    for (const t of ['assistant', 'token', 'tool-call', 'tool-result', 'injected']) {
      expect(THINKING_SEAL_TYPES.has(t)).toBe(true);
    }
  });
});
