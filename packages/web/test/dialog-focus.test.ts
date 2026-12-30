import { describe, expect, it } from 'vitest';
import { isTopModal, pushModal, removeModal } from '../src/dialog-focus';

describe('modal stack ordering', () => {
  it('only treats the most recently opened modal as top', () => {
    const preview = Symbol('preview');
    const approval = Symbol('approval');
    pushModal(preview);
    expect(isTopModal(preview)).toBe(true);
    expect(isTopModal(approval)).toBe(false);

    pushModal(approval);
    expect(isTopModal(approval)).toBe(true);
    expect(isTopModal(preview)).toBe(false);

    removeModal(approval);
    expect(isTopModal(preview)).toBe(true);
    expect(isTopModal(approval)).toBe(false);

    removeModal(preview);
    expect(isTopModal(preview)).toBe(false);
  });

  it('re-registering a modal moves it to the top and ignores unknown removals', () => {
    const first = Symbol('first');
    const second = Symbol('second');
    pushModal(first);
    pushModal(second);
    pushModal(first);
    expect(isTopModal(first)).toBe(true);
    expect(isTopModal(second)).toBe(false);

    removeModal(Symbol('unknown'));
    expect(isTopModal(first)).toBe(true);
    removeModal(first);
    expect(isTopModal(second)).toBe(true);
    removeModal(second);
    expect(isTopModal(second)).toBe(false);
  });
});
