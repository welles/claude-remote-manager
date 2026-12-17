import { TestBed } from '@angular/core/testing';
import { UnsavedWork } from '../pwa/unsaved-work';
import { SessionDrafts } from './session-drafts';

describe('SessionDrafts', () => {
  it('keeps unsent text per session and forgets empty text', () => {
    const drafts = TestBed.inject(SessionDrafts);
    drafts.set('s1', 'half a message');
    drafts.set('s2', 'other');
    expect(drafts.get('s1')).toBe('half a message');
    drafts.set('s1', '');
    expect(drafts.get('s1')).toBe('');
    expect(drafts.get('s2')).toBe('other');
  });

  it('counts as unsaved work while any text waits', () => {
    const drafts = TestBed.inject(SessionDrafts);
    const unsaved = TestBed.inject(UnsavedWork);
    expect(unsaved.any()).toBe(false);
    drafts.set('s1', 'half a message');
    expect(unsaved.any()).toBe(true);
    drafts.set('s1', '');
    expect(unsaved.any()).toBe(false);
  });
});
