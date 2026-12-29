import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import {
  ActivatedRoute,
  convertToParamMap,
  provideRouter,
} from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import type {
  RemoteHistoryMessage,
  SessionEvent,
} from '@claude-remote-manager/shared-types';
import { WEBSOCKET_FACTORY } from '../sessions/session-socket';
import { SessionDrafts } from '../sessions/session-drafts';
import { MessageComposer } from '../sessions/message-composer';
import {
  FakeWebSocket,
  fakeWebSocketFactory,
} from '../sessions/testing/fake-websocket';
import { By } from '@angular/platform-browser';
import { RemoteSessionView } from './remote-session-view';
import { remoteSession } from './testing/remote-session';

const ids = { accountId: 'main', sessionId: 'cse_01Fake' };
const user = (seq: number, text: string): SessionEvent => ({
  type: 'user.message',
  id: `u${seq}`,
  text,
  seq,
  at: null,
});
const history = (
  events: SessionEvent[],
  overrides: Partial<RemoteHistoryMessage> = {},
): RemoteHistoryMessage => ({
  type: 'remote.history',
  ...ids,
  session: remoteSession(),
  connection: 'live',
  events,
  before: null,
  ...overrides,
});

describe('RemoteSessionView', () => {
  let http: HttpTestingController;
  let fixture: ComponentFixture<RemoteSessionView>;
  let element: HTMLElement;

  beforeEach(async () => {
    FakeWebSocket.instances = [];
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: WEBSOCKET_FACTORY, useValue: fakeWebSocketFactory },
        {
          provide: ActivatedRoute,
          useValue: {
            paramMap: new BehaviorSubject(
              convertToParamMap({ accountId: 'main', id: 'cse_01Fake' }),
            ),
          },
        },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(RemoteSessionView);
    element = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    FakeWebSocket.last.open();
    await fixture.whenStable();
  });

  const receive = async (
    ...messages: Parameters<FakeWebSocket['receive']>[0][]
  ) => {
    messages.forEach((message) => FakeWebSocket.last.receive(message));
    await fixture.whenStable();
  };
  const messages = () =>
    [...element.querySelectorAll('.user-message')].map((item) =>
      item.textContent?.trim(),
    );
  const find = (id: string) =>
    element.querySelector<HTMLElement>(`[data-testid="${id}"]`);

  it('subscribes, shows the history and what comes', async () => {
    expect(FakeWebSocket.last.sent).toContainEqual(
      expect.objectContaining({ type: 'remote.subscribe', ...ids }),
    );
    await receive(
      history([user(1000, 'First')]),
      { type: 'remote.event', ...ids, event: user(2000, 'Second') },
      // Known already, and another session's.
      { type: 'remote.event', ...ids, event: user(2000, 'Second') },
      {
        type: 'remote.event',
        accountId: 'main',
        sessionId: 'cse_other',
        event: user(3000, 'Not mine'),
      },
    );
    expect(messages()).toEqual(['First', 'Second']);
    expect(element.textContent).toContain('Game server');
    expect(find('attach-image')).toBeNull();
  });

  it('leaves out what Anthropic does not tell about a turn', async () => {
    await receive(
      history([
        user(1000, 'First'),
        {
          type: 'turn.result',
          subtype: 'success',
          isError: false,
          interrupted: false,
          durationMs: 0,
          numTurns: 1,
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            cacheCreationInputTokens: 0,
            cacheReadInputTokens: 0,
            costUsd: 0,
          },
          errors: [],
          seq: 2000,
          at: '2026-12-29T19:17:56.731Z',
        },
      ]),
    );
    const turn = find('turn-time')?.parentElement?.textContent;
    expect(turn).toBeTruthy();
    expect(turn).not.toMatch(/tokens|\$| s /);
    expect(find('remote-facts')?.textContent).toContain('Opus 5.6');
  });

  it('sends a message and empties the input only when it went out', async () => {
    await receive(history([]));
    const composer = fixture.debugElement.query(By.directive(MessageComposer))
      .componentInstance as MessageComposer;
    const send = () =>
      composer.send.emit({
        id: null,
        text: 'Go on',
        attachmentIds: [],
        references: [],
      });
    const url =
      '/api/remote-control/accounts/main/sessions/cse_01Fake/messages';
    composer.draft.set('Go on');
    send();
    const failed = http.expectOne(url);
    const { id } = failed.request.body as { id: string };
    failed.flush({ message: 'Gone' }, { status: 404, statusText: 'Not Found' });
    await fixture.whenStable();
    expect(composer.draft()).toBe('Go on');
    expect(element.textContent).toContain('Gone');
    send();
    const request = http.expectOne(url);
    // It may have arrived: the same message again, not another one.
    expect(request.request.body).toEqual({ id, text: 'Go on' });
    request.flush(null);
    await fixture.whenStable();
    expect(composer.draft()).toBe('');
    send();
    const next = http.expectOne(url);
    expect((next.request.body as { id: string }).id).not.toBe(id);
    next.flush(null);
  });

  it('forgets the draft of a message sent just before leaving', async () => {
    await receive(history([]));
    const composer = fixture.debugElement.query(By.directive(MessageComposer))
      .componentInstance as MessageComposer;
    composer.draft.set('Go on');
    await fixture.whenStable();
    const drafts = TestBed.inject(SessionDrafts);
    expect(drafts.get('cse_01Fake')).toBe('Go on');
    composer.send.emit({
      id: null,
      text: 'Go on',
      attachmentIds: [],
      references: [],
    });
    const request = http.expectOne(
      '/api/remote-control/accounts/main/sessions/cse_01Fake/messages',
    );
    fixture.destroy();
    request.flush(null);
    expect(drafts.get('cse_01Fake')).toBe('');
  });

  it('says that an approval waits, to be answered elsewhere', async () => {
    await receive(history([]), {
      type: 'remote.state',
      ...ids,
      session: remoteSession({
        state: 'needs-you',
        pendingAction: 'Create hello.txt',
      }),
      connection: 'live',
      message: null,
    });
    expect(find('needs-you')?.textContent).toContain('Create hello.txt');
    expect(find('needs-you')?.querySelector('a')?.getAttribute('href')).toBe(
      'https://claude.ai/code/session_01Fake',
    );
  });

  it('puts earlier messages above the ones shown', async () => {
    await receive(history([user(3000, 'New')], { before: 'cursor' }));
    find('load-older')?.click();
    http
      .expectOne(
        '/api/remote-control/accounts/main/sessions/cse_01Fake/events?before=cursor',
      )
      .flush({ events: [user(1000, 'Old')], before: null });
    await fixture.whenStable();
    expect(messages()).toEqual(['Old', 'New']);
    expect(find('load-older')).toBeNull();
    // The connection came back: the older ones stay.
    await receive(history([user(3000, 'New'), user(4000, 'Newer')]));
    expect(messages()).toEqual(['Old', 'New', 'Newer']);
  });

  it('shows why a session cannot be followed and tries again', async () => {
    const request = FakeWebSocket.last.sent.findLast(
      (frame) => (frame as { type: string }).type === 'remote.subscribe',
    ) as { requestId: string };
    await receive({
      type: 'error',
      requestId: request.requestId,
      message: 'Not reachable any more',
    });
    expect(find('failure')?.textContent).toContain('Not reachable any more');
    const count = FakeWebSocket.last.sent.length;
    find('failure')?.querySelector('button')?.click();
    await fixture.whenStable();
    expect(find('failure')).toBeNull();
    expect(FakeWebSocket.last.sent.length).toBe(count + 1);
  });
});
