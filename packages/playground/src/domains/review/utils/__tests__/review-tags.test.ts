import { describe, expect, it } from 'vitest';

import {
  UNTAGGED_TAG,
  filterReviewItemsByTag,
  getReviewTagOptions,
  getReviewTagVocabulary,
  mergeTags,
} from '../review-tags';

const items = [{ tags: ['alpha', 'beta'] }, { tags: ['beta'] }, { tags: [] }];

describe('review tags', () => {
  describe('when listing tag options', () => {
    it('leads with Untagged, then puts the most used tags first', () => {
      expect(getReviewTagOptions(items).map(option => option.value)).toEqual([UNTAGGED_TAG, 'beta', 'alpha']);
    });

    it('offers no Untagged option once every item has a tag', () => {
      expect(getReviewTagOptions(items.slice(0, 2)).map(option => option.value)).toEqual(['beta', 'alpha']);
    });
  });

  describe('when filtering by tag', () => {
    it('keeps the items carrying the tag', () => {
      expect(filterReviewItemsByTag(items, 'alpha')).toEqual([items[0]]);
    });

    it('keeps the items without tags for Untagged', () => {
      expect(filterReviewItemsByTag(items, UNTAGGED_TAG)).toEqual([items[2]]);
    });

    it('keeps every item when no tag is picked', () => {
      expect(filterReviewItemsByTag(items, undefined)).toBe(items);
    });
  });

  describe('when building the vocabulary', () => {
    it('merges the dataset tags with the items tags, each once, sorted', () => {
      expect(getReviewTagVocabulary(['gamma', 'alpha'], items)).toEqual(['alpha', 'beta', 'gamma']);
    });
  });

  describe('when merging proposed tags', () => {
    it('adds the new tags after the item ones, each once', () => {
      expect(mergeTags({ tags: ['alpha'] }, ['beta', 'alpha'])).toEqual(['alpha', 'beta']);
    });
  });
});
