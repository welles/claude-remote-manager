import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { Component, viewChild } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type {
  CleanupDirectory,
  DeletionPreview,
} from '@claude-remote-manager/shared-types';
import { sessionSecret } from '../secrets/testing/session-secret';
import { words } from '../testing/text';
import { Toasts } from '../ui/toasts';
import { DeleteSessionsDialog } from './delete-sessions-dialog';
import { sessionDto } from './testing/session-dto';

const dirty = {
  position: 0,
  kind: 'clone',
  name: 'acme/app',
  loss: {
    files: ['draft.txt'],
    fileCount: 1,
    unpushedCommits: [],
    unpushedCount: 0,
    stashes: 0,
    bytes: null,
    clean: false,
  },
  error: null,
} as unknown as CleanupDirectory;

const preview = (
  sessionId: string,
  overrides: Partial<DeletionPreview> = {},
): DeletionPreview => ({
  sessionId,
  blocked: null,
  directories: [],
  transcript: true,
  attachments: 0,
  shownFiles: 0,
  secrets: [],
  pullRequests: 0,
  usage: sessionDto().usage,
  ...overrides,
});

@Component({
  imports: [DeleteSessionsDialog],
  template: `<app-delete-sessions-dialog
    (deleted)="deleted.push($event)"
    (finished)="finished = finished + 1"
  />`,
})
class Host {
  readonly dialog = viewChild.required(DeleteSessionsDialog);
  readonly deleted: string[] = [];
  finished = 0;
}

describe('DeleteSessionsDialog', () => {
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [Host],
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  const open = async (...ids: string[]) => {
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    const settle = async () => {
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };
    fixture.componentInstance
      .dialog()
      .show(ids.map((id) => sessionDto({ id, title: `Title ${id}` })));
    await settle();
    const find = <T extends HTMLElement>(testId: string) =>
      element.querySelector<T>(`[data-testid="${testId}"]`);
    const click = async (testId: string, inner = '') => {
      element
        .querySelector<HTMLElement>(`[data-testid="${testId}"] ${inner}`)
        ?.click();
      await settle();
    };
    return { fixture, host: fixture.componentInstance, find, click, settle };
  };
  const flushPreview = (id: string, overrides?: Partial<DeletionPreview>) =>
    http
      .expectOne(`/api/sessions/${id}/deletion`)
      .flush(preview(id, overrides));
  const expectDelete = (id: string) =>
    http.expectOne(`/api/sessions/${id}/delete`);
  const notFound = { status: 404, statusText: 'Not Found' };

  it('keeps sessions with unsaved work or secrets by default', async () => {
    const view = await open('a', 'b', 'c', 'gone');
    flushPreview('a');
    flushPreview('b', { directories: [dirty] });
    const confirm = () =>
      view.find<HTMLButtonElement>('delete-sessions-confirm');
    await view.settle();
    expect(confirm()?.disabled).toBe(true); // not all checked yet
    flushPreview('c', { secrets: [sessionSecret()] });
    http
      .expectOne('/api/sessions/gone/deletion')
      .flush({ message: 'not found' }, notFound);
    await view.settle();

    const risky = words(view.find('delete-sessions-risky'));
    expect(risky).toContain('2 sessions with unsaved work or secrets');
    expect(risky).toContain('Title b');
    expect(risky).toContain('draft.txt');
    expect(risky).toContain('SIGNING_KEY');
    expect(words(confirm())).toBe('Delete 1 session');

    await view.click('delete-sessions-confirm');
    const request = expectDelete('a');
    expect(request.request.body).toEqual({
      confirm: true,
      onlyArchived: true,
      acceptLoss: false,
    });
    request.flush(null);
    await view.settle();
    expect(view.host.deleted).toEqual(['a']);
    expect(view.host.finished).toBe(1);
    expect(TestBed.inject(Toasts).all()).toMatchObject([
      {
        title: '1 session deleted',
        kind: 'info',
        lines: ['2 sessions with unsaved work or secrets kept.'],
      },
    ]);
  });

  it('deletes them too, one after another, once the loss is accepted; reports failures', async () => {
    const view = await open('a', 'b', 'c');
    flushPreview('a');
    flushPreview('b', {
      directories: [dirty],
      secrets: [sessionSecret()],
    });
    flushPreview('c');
    await view.settle();
    await view.click('delete-sessions-accept', 'input');
    await view.click('delete-sessions-confirm');
    http.expectNone('/api/sessions/b/delete');
    expectDelete('a').flush(
      { message: 'The session is not archived any more' },
      { status: 409, statusText: 'Conflict' },
    );
    const risky = expectDelete('b');
    expect(risky.request.body).toEqual({
      confirm: true,
      onlyArchived: true,
      acceptLoss: true,
      acceptSecretLoss: [sessionSecret().id],
    });
    risky.flush(null);
    // Deleted elsewhere meanwhile: counts as deleted.
    expectDelete('c').flush({ message: 'not found' }, notFound);
    await view.settle();
    expect(view.host.deleted).toEqual(['b', 'c']);
    expect(TestBed.inject(Toasts).all()).toMatchObject([
      {
        title: '2 sessions deleted',
        kind: 'error',
        lines: ['Title a: The session is not archived any more'],
      },
    ]);
  });

  it('stops after the session being deleted', async () => {
    const view = await open('a', 'b');
    flushPreview('a');
    flushPreview('b');
    await view.settle();
    await view.click('delete-sessions-confirm');
    await view.click('delete-sessions-stop');
    expectDelete('a').flush(null);
    await view.settle();
    http.expectNone('/api/sessions/b/delete');
    expect(TestBed.inject(Toasts).all()).toMatchObject([
      {
        title: '1 session deleted',
        lines: ['Stopped: 1 session not deleted.'],
      },
    ]);
  });

  it('shows a deletion that still runs after coming back, and closes with it', async () => {
    const first = await open('a', 'b');
    flushPreview('a');
    flushPreview('b');
    await first.settle();
    await first.click('delete-sessions-confirm');
    first.fixture.destroy();
    const second = await open('a', 'b'); // reads nothing, starts nothing
    expect(words(second.find('delete-sessions-progress'))).toContain('1 of 2');
    await second.click('delete-sessions-stop');
    expectDelete('a').flush(null);
    await second.settle();
    http.expectNone('/api/sessions/b/delete');
    expect(second.find('delete-sessions-progress')).toBeNull();
    expect(second.host.finished).toBe(1);
    expect(TestBed.inject(Toasts).all()).toHaveLength(1);
  });

  it('goes on after the page was left', async () => {
    const view = await open('a', 'b');
    flushPreview('a');
    flushPreview('b');
    await view.settle();
    await view.click('delete-sessions-confirm');
    view.fixture.destroy();
    expectDelete('a').flush(null);
    expectDelete('b').flush(null);
    expect(TestBed.inject(Toasts).all()).toMatchObject([
      { title: '2 sessions deleted' },
    ]);
  });
});
