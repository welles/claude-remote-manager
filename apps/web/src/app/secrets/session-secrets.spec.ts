import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type {
  SessionDto,
  SessionSecretDto,
} from '@claude-remote-manager/shared-types';
import { applyEvent } from '../sessions/conversation';
import { sessionDto } from '../sessions/testing/session-dto';
import { Toasts } from '../ui/toasts';
import { secretBytes, SessionSecretCard } from './session-secret-card';
import { SessionSecretsPanel } from './session-secrets-panel';
import { sessionSecret } from './testing/session-secret';

describe('secrets of a session', () => {
  let http: HttpTestingController;
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => {
    http.verify();
    if (clipboard) {
      Object.defineProperty(navigator, 'clipboard', clipboard);
    } else {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  const card = async (secret: SessionSecretDto, available = true) => {
    const fixture = TestBed.createComponent(SessionSecretCard);
    fixture.componentRef.setInput('sessionId', 's1');
    fixture.componentRef.setInput('secret', secret);
    fixture.componentRef.setInput('available', available);
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const find = (testId: string) =>
      element.querySelector(
        `[data-testid="${testId}"]`,
      ) as HTMLButtonElement | null;
    const settle = async () => {
      await new Promise((resolve) => setTimeout(resolve));
      await fixture.whenStable();
    };
    return { element, find, settle };
  };
  const answer = (value: string) =>
    http
      .expectOne('/api/sessions/s1/secrets/x1/value')
      .flush({ value, encoding: 'utf8' });

  it('fetches the value only when it is shown, and forgets it', async () => {
    const view = await card(sessionSecret());
    expect(view.element.textContent).toContain('not saved by you yet');
    view.find('session-secret-show')?.click();
    answer('the-key');
    await view.settle();
    expect(view.find('session-secret-value')?.textContent).toBe('the-key');
    view.find('session-secret-show')?.click();
    await view.settle();
    expect(view.find('session-secret-value')).toBeNull();
  });

  it('copies the value without showing it', async () => {
    const written: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => void written.push(text),
      },
    });
    const view = await card(sessionSecret());
    view.find('session-secret-copy')?.click();
    // As `openssl rand … > file` writes it.
    answer('the-key\n');
    await view.settle();
    expect(written).toEqual(['the-key']);
    expect(view.find('session-secret-value')).toBeNull();
    expect(TestBed.inject(Toasts).all()).toMatchObject([
      { title: 'SIGNING_KEY copied' },
    ]);
  });

  it('shows the value to select it when it cannot be copied', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });
    const view = await card(sessionSecret());
    view.find('session-secret-copy')?.click();
    answer('the-key');
    await view.settle();
    expect(view.find('session-secret-value')?.textContent).toBe('the-key');
  });

  it('offers only what is possible', async () => {
    const binary = await card(sessionSecret({ binary: true }));
    expect(binary.find('session-secret-copy')).toBeNull();
    expect(binary.find('session-secret-download')).not.toBeNull();
    const entered = await card(sessionSecret({ origin: 'user' }));
    expect(entered.element.textContent).toContain('entered by you');
    expect(entered.element.querySelector('button')).toBeNull();
    const gone = await card(sessionSecret(), false);
    expect(gone.element.textContent).toContain('Replaced or removed');
    expect(gone.element.querySelector('button')).toBeNull();
  });

  it('downloads binary content byte by byte', () => {
    expect([...secretBytes({ value: 'AP8K', encoding: 'base64' })]).toEqual([
      0, 255, 10,
    ]);
  });

  it('keeps a secret as an app-wide one', async () => {
    const fixture = TestBed.createComponent(SessionSecretsPanel);
    fixture.componentRef.setInput('sessionId', 's1');
    fixture.componentRef.setInput('secrets', [
      sessionSecret(),
      sessionSecret({ id: 'x2', name: 'KEPT', keptAs: 'KEPT' }),
    ]);
    const changed: SessionDto[] = [];
    fixture.componentInstance.changed.subscribe((session) =>
      changed.push(session),
    );
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const buttons = element.querySelectorAll<HTMLButtonElement>(
      '[data-testid="session-secret-keep"]',
    );
    expect(buttons).toHaveLength(1);
    buttons[0].click();
    await fixture.whenStable();
    element
      .querySelector<HTMLButtonElement>('[data-testid="keep-secret-confirm"]')
      ?.click();
    const request = http.expectOne('/api/sessions/s1/secrets/x1/keep');
    expect(request.request.body).toEqual({
      name: 'SIGNING_KEY',
      description: 'Signs releases',
    });
    request.flush(sessionDto());
    expect(changed).toHaveLength(1);
  });

  it('shows a handed over secret at its tool call, once', () => {
    const call = applyEvent([], {
      type: 'tool.call',
      messageId: 'm1',
      seq: 1,
      at: null,
      toolUseId: 't1',
      name: 'mcp__crm__hand_over_secret',
      input: { path: '/tmp/key', name: 'SIGNING_KEY' },
      parentToolUseId: null,
    });
    const event = {
      type: 'secret.handed_over' as const,
      seq: 2,
      at: null,
      toolUseId: 't1',
      secret: sessionSecret(),
    };
    const items = applyEvent(applyEvent(call, event), event);
    expect(items).toMatchObject([{ kind: 'tool', secrets: [{ id: 'x1' }] }]);
    expect(applyEvent([], { ...event, toolUseId: null })).toMatchObject([
      { kind: 'secret' },
    ]);
  });
});
