import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { EditorDriver } from '../testing/editor';
import { words } from '../testing/text';
import { MessageComposer, type ComposedMessage } from './message-composer';

const png = (name = 'shot.png') =>
  new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, {
    type: 'image/png',
  });

describe('MessageComposer', () => {
  let fixture: ComponentFixture<MessageComposer>;
  let http: HttpTestingController;
  let sent: ComposedMessage[];
  let element: HTMLElement;

  beforeEach(async () => {
    URL.createObjectURL = vi.fn(() => 'blob:preview');
    URL.revokeObjectURL = vi.fn();
    TestBed.configureTestingModule({
      imports: [MessageComposer],
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(MessageComposer);
    sent = [];
    fixture.componentInstance.send.subscribe((message) => sent.push(message));
    await fixture.whenStable();
    element = fixture.nativeElement as HTMLElement;
  });

  afterEach(() => http.verify());

  const button = (testId: string) =>
    element.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement;
  const paste = async (...files: File[]) => {
    const event = new Event('paste', { cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, 'clipboardData', {
      value: {
        items: files.map((file) => ({
          kind: 'file',
          getAsFile: () => file,
        })),
      },
    });
    new EditorDriver(element).view.contentDOM.dispatchEvent(event);
    await fixture.whenStable();
    return event;
  };

  it('uploads pasted images and sends them with the message', async () => {
    const event = await paste(png());
    expect(event.defaultPrevented).toBe(true);
    const upload = http.expectOne('/api/attachments');
    expect(upload.request.headers.get('Content-Type')).toBe('image/png');
    expect(upload.request.headers.get('X-File-Name')).toBe('shot.png');
    // While uploading, the message cannot be sent yet.
    expect(button('send').disabled).toBe(true);
    expect(element.textContent).toContain('Uploading');
    upload.flush({
      id: 'a1',
      name: 'shot.png',
      mediaType: 'image/png',
      size: 4,
    });
    await fixture.whenStable();
    expect(button('send').disabled).toBe(false);
    button('send').click();
    expect(sent).toEqual([
      { id: null, text: '', attachmentIds: ['a1'], references: [] },
    ]);
    fixture.componentInstance.clear();
    await fixture.whenStable();
    expect(element.querySelector('[data-testid="draft-image"]')).toBeNull();
  });

  it('stops the upload of a file removed while it runs', async () => {
    await paste(png('a.png'));
    const upload = http.expectOne('/api/attachments');
    button('remove-image').click();
    await fixture.whenStable();
    expect(upload.cancelled).toBe(true);
    expect(element.querySelector('[data-testid="draft-image"]')).toBeNull();
  });

  it('stops running uploads when the input goes away', async () => {
    await paste(png('a.png'));
    const upload = http.expectOne('/api/attachments');
    fixture.destroy();
    expect(upload.cancelled).toBe(true);
  });

  it('lets images be removed and attaches other files as files', async () => {
    await paste(png('a.png'), png('b.png'));
    const [first, second] = http.match('/api/attachments');
    expect(first.request.headers.get('Content-Type')).toBe('image/png');
    first.flush({ id: 'a1', name: 'a.png', mediaType: 'image/png', size: 4 });
    second.flush({ id: 'a2', name: 'b.png', mediaType: 'image/png', size: 4 });
    await fixture.whenStable();
    button('remove-image').click();
    await fixture.whenStable();
    expect(
      element.querySelectorAll('[data-testid="draft-image"]'),
    ).toHaveLength(1);

    const picker = element.querySelector(
      '[data-testid="image-picker"]',
    ) as HTMLInputElement;
    expect(picker.accept).toBe('');
    const sheet = new File(['a;b'], 'Q3.xlsx', {
      type: 'application/vnd.ms-excel',
    });
    const huge = new File(['x'], 'huge.zip', { type: 'application/zip' });
    Object.defineProperty(huge, 'size', { value: 100_000_001 });
    Object.defineProperty(picker, 'files', {
      value: [sheet, huge],
      configurable: true,
    });
    picker.dispatchEvent(new Event('change'));
    await fixture.whenStable();
    expect(
      element.querySelector('[data-testid="image-notice"]')?.textContent,
    ).toContain('huge.zip is larger than 100 MB');
    const upload = http.expectOne('/api/attachments');
    // As a file: a body type no cross-site form can send, its own type aside.
    expect(upload.request.headers.get('Content-Type')).toBe(
      'application/octet-stream',
    );
    expect(upload.request.headers.get('X-Media-Type')).toBe(
      'application/vnd.ms-excel',
    );
    upload.flush({
      id: 'f1',
      name: 'Q3.xlsx',
      mediaType: 'application/vnd.ms-excel',
      size: 3,
      kind: 'file',
    });
    await fixture.whenStable();
    expect(
      element.querySelector('[data-testid="draft-file"]')?.textContent,
    ).toContain('Q3.xlsx');
    expect(
      element.querySelector('[data-testid="draft-file"]')?.textContent,
    ).toContain('3 B');

    const textarea = new EditorDriver(element);
    textarea.type('Look');
    textarea.press('Enter', { ctrlKey: true });
    expect(sent).toEqual([
      { id: null, text: 'Look', attachmentIds: ['a2', 'f1'], references: [] },
    ]);
  });

  it('shows what the server made of an upload', async () => {
    // No type from the browser, an image by its content.
    await paste(new File(['png'], 'shot', { type: '' }));
    const upload = http.expectOne('/api/attachments');
    expect(upload.request.headers.get('Content-Type')).toBe(
      'application/octet-stream',
    );
    upload.flush({
      id: 'a1',
      name: 'shot',
      mediaType: 'image/png',
      size: 3,
      kind: 'image',
    });
    await fixture.whenStable();
    expect(
      element
        .querySelector('[data-testid="draft-image"] img')
        ?.getAttribute('src'),
    ).toBe('/api/attachments/a1');
    expect(element.querySelector('[data-testid="draft-file"]')).toBeNull();
  });

  it('keeps the repository of a restored #12 when there are several', async () => {
    fixture.componentRef.setInput('githubRepositories', [
      'acme/app',
      'acme/lib',
    ]);
    fixture.componentInstance.restore(
      'm1',
      'Fix #12',
      [],
      [
        {
          token: '#12',
          repository: 'acme/lib',
          number: 12,
          comments: true,
          diff: false,
          status: 'resolved',
          kind: 'issue',
          title: 'Bug',
          state: 'open',
          draft: false,
          url: 'https://github.com/acme/lib/issues/12',
          error: null,
          notes: [],
        },
      ],
    );
    await fixture.whenStable();
    const textarea = new EditorDriver(element);
    expect(textarea.value).toBe('Fix acme/lib#12');
  });

  it('sends a message that was not sent again under its ID', async () => {
    fixture.componentInstance.restore('m1', 'Again', [
      { id: 'a1', name: 'a.png', mediaType: 'image/png', size: 4 },
    ]);
    await fixture.whenStable();
    expect(
      (
        element.querySelector(
          '[data-testid="draft-image"] img',
        ) as HTMLImageElement
      ).src,
    ).toContain('/api/attachments/a1');
    button('send').click();
    expect(sent).toEqual([
      { id: 'm1', text: 'Again', attachmentIds: ['a1'], references: [] },
    ]);
  });

  it('shows the suggested message as placeholder, to take or send', async () => {
    fixture.componentRef.setInput('suggestion', 'Run the tests');
    await fixture.whenStable();
    const textarea = new EditorDriver(element);
    expect(textarea.placeholder).toBe('Run the tests');
    expect(textarea.element.hasAttribute('data-suggestion')).toBe(true);

    // Send with the empty input sends it as it is.
    expect(button('send').disabled).toBe(false);
    button('send').click();
    expect(sent.at(-1)?.text).toBe('Run the tests');

    // Tab puts it into the input to edit.
    const tab = textarea.press('Tab');
    await fixture.whenStable();
    expect(tab.defaultPrevented).toBe(true);
    expect(textarea.value).toBe('Run the tests');
    expect(textarea.element.hasAttribute('data-suggestion')).toBe(false);
    expect(button('take-suggestion')).toBeNull();

    // So does the edit button (touch screens).
    fixture.componentInstance.clear();
    await fixture.whenStable();
    button('take-suggestion').click();
    await fixture.whenStable();
    expect(textarea.value).toBe('Run the tests');

    // Typed text wins over the suggestion.
    textarea.type('Something else');
    await fixture.whenStable();
    button('send').click();
    expect(sent.at(-1)?.text).toBe('Something else');

    fixture.componentRef.setInput('suggestion', null);
    fixture.componentInstance.clear();
    await fixture.whenStable();
    const plainTab = textarea.press('Tab');
    expect(plainTab.defaultPrevented).toBe(false);
    expect(textarea.placeholder).toBe('Message');
    expect(button('send').disabled).toBe(true);
  });

  it('does not send a suggestion longer than the input shows', async () => {
    const textarea = new EditorDriver(element);
    // jsdom has no layout: the suggestion takes more than 8 lines.
    Object.defineProperty(textarea.view.contentDOM, 'scrollHeight', {
      value: 500,
    });
    fixture.componentRef.setInput('suggestion', 'A long suggestion');
    await fixture.whenStable();
    expect(textarea.placeholder).toBe('A long suggestion');
    expect(button('send').disabled).toBe(true);
  });

  it('does not send the suggestion instead of an image that failed', async () => {
    fixture.componentRef.setInput('suggestion', 'Run the tests');
    await paste(png());
    http
      .expectOne('/api/attachments')
      .flush('nope', { status: 500, statusText: 'Server Error' });
    await fixture.whenStable();
    const textarea = new EditorDriver(element);
    expect(textarea.placeholder).toBe('Message');
    expect(button('send').disabled).toBe(true);
  });

  it('completes @ references from the session’s files', async () => {
    fixture.componentRef.setInput('sessionId', 's1');
    fixture.componentRef.setInput('showRepository', true);
    await fixture.whenStable();
    const textarea = new EditorDriver(element);
    const type = async (value: string) => {
      textarea.type(value);
      await new Promise((resolve) => setTimeout(resolve, 200));
    };
    await type('Look at @log');
    http
      .expectOne(
        (request) =>
          request.url === '/api/sessions/s1/files' &&
          request.params.get('query') === 'log',
      )
      .flush({
        files: [
          {
            directory: 0,
            repository: 'acme/app',
            path: 'src/login.ts',
            mention: '@src/login.ts',
          },
          {
            directory: 1,
            repository: 'acme/lib',
            path: 'docs/log book.md',
            mention: '@"/w/acme/lib/docs/log book.md"',
          },
        ],
        truncated: false,
      });
    await fixture.whenStable();
    const options = element.querySelectorAll('[data-testid="mention"]');
    expect([...options].map((option) => words(option))).toEqual([
      'src/login.ts acme/app',
      'docs/log book.md acme/lib',
    ]);
    // The combobox points at the list it controls.
    const list = element.querySelector('[data-testid="mentions"]');
    expect(list?.id).toBeTruthy();
    expect(textarea.element.getAttribute('aria-controls')).toBe(list?.id);
    const key = (name: string) => textarea.press(name);
    key('ArrowDown');
    key('Enter');
    await fixture.whenStable();
    expect(textarea.value).toBe('Look at @"/w/acme/lib/docs/log book.md" ');
    expect(element.querySelector('[data-testid="mentions"]')).toBeNull();
    expect(textarea.element.hasAttribute('aria-controls')).toBe(false);
    // Enter sent nothing.
    expect(sent).toEqual([]);

    // Without "@" before the caret: no request.
    await type('plain text');
    http.expectNone('/api/sessions/s1/files');
  });
  it('completes slash commands at the start of a message', async () => {
    fixture.componentRef.setInput('sessionId', 's1');
    await fixture.whenStable();
    const textarea = new EditorDriver(element);
    const type = async (value: string) => {
      textarea.type(value);
      await fixture.whenStable();
    };
    const command = (name: string, extra: object = {}) => ({
      name,
      description: `${name} it`,
      argumentHint: '',
      aliases: [],
      builtin: false,
      ...extra,
    });
    await type('/re');
    http.expectOne('/api/sessions/s1/slash-commands').flush({
      source: 'session',
      commands: [
        command('compact', { builtin: true }),
        command('review', { argumentHint: '<pr>' }),
        command('pre-review'),
        command('usage', { aliases: ['cost'] }),
      ],
    });
    await fixture.whenStable();
    const names = () =>
      [
        ...element.querySelectorAll(
          '[data-testid="command"] [data-testid="command-name"]',
        ),
      ].map((option) => words(option));
    // Starting with what was typed first, then containing it.
    expect(names()).toEqual(['/review <pr>', '/pre-review']);
    expect(textarea.element.getAttribute('aria-controls')).toBe('command-list');
    // Aliases count.
    await type('/co');
    expect(names()).toEqual(['/compact', '/usage']);
    await type('/re');
    textarea.press('Enter');
    await fixture.whenStable();
    expect(textarea.value).toBe('/review ');
    expect(element.querySelector('[data-testid="commands"]')).toBeNull();
    expect(sent).toEqual([]);

    // Only at the start of the message, before a space.
    await type('Run /re');
    await type('/review now');
    expect(element.querySelector('[data-testid="commands"]')).toBeNull();
    http.expectNone('/api/sessions/s1/slash-commands');
  });

  it('offers no slash commands for an engine without them, and names its agent', async () => {
    fixture.componentRef.setInput('sessionId', 's1');
    fixture.componentRef.setInput('slashCommands', false);
    fixture.componentRef.setInput('agent', 'Codex');
    fixture.componentRef.setInput('running', true);
    await fixture.whenStable();
    new EditorDriver(element).type('/re');
    await fixture.whenStable();
    http.expectNone('/api/sessions/s1/slash-commands');
    expect(element.querySelector('[data-testid="commands"]')).toBeNull();
    expect(button('interrupt').title).toBe('Stop Codex');
  });

  it('keeps the next line, drops stale lists and stays in range', async () => {
    fixture.componentRef.setInput('sessionId', 's1');
    await fixture.whenStable();
    const textarea = new EditorDriver(element);
    const command = (name: string) => ({
      name,
      description: '',
      argumentHint: '',
      aliases: [],
      builtin: false,
    });
    const key = (name: string) => textarea.press(name);
    // Typing "/re" in front of a second line.
    textarea.type('/re\nmore', 3);
    await fixture.whenStable();
    const first = http.expectOne('/api/sessions/s1/slash-commands');
    // The list closes and opens again: a second request.
    textarea.moveCaret(0);
    textarea.moveCaret(3);
    await fixture.whenStable();
    const second = http.expectOne('/api/sessions/s1/slash-commands');
    second.flush({ source: 'session', commands: [command('review')] });
    // The older answer arrives late: ignored.
    first.flush({
      source: 'user',
      commands: [command('remote'), command('rename'), command('resume')],
    });
    await fixture.whenStable();
    expect(
      [...element.querySelectorAll('[data-testid="command"]')].length,
    ).toBe(1);
    key('ArrowDown');
    key('ArrowDown');
    expect(textarea.element.getAttribute('aria-activedescendant')).toBe(
      'command-0',
    );
    key('Enter');
    await fixture.whenStable();
    expect(textarea.value).toBe('/review \nmore');
  });

  it('completes # references from GitHub and sends them with the chosen extras', async () => {
    fixture.componentRef.setInput('githubRepositories', [
      'acme/app',
      'acme/lib',
    ]);
    await fixture.whenStable();
    const textarea = new EditorDriver(element);
    const type = async (value: string) => {
      textarea.type(value);
      await new Promise((resolve) => setTimeout(resolve, 200));
    };
    const summary = (repository: string, number: number, title: string) => ({
      repository,
      number,
      kind: number === 3 ? 'pull_request' : 'issue',
      title,
      state: 'open',
      draft: false,
      url: `https://github.com/${repository}/issues/${number}`,
      author: 'bob',
      updatedAt: null,
    });
    await type('Fix #log');
    http
      .expectOne(
        (request) =>
          request.url === '/api/github/references' &&
          request.params.get('query') === 'log' &&
          request.params.get('repositories') === 'acme/app,acme/lib',
      )
      .flush({
        results: [
          summary('acme/app', 12, 'Login fails'),
          summary('acme/lib', 3, 'Log helper'),
        ],
        errors: ['acme/lib: rate limit'],
      });
    await fixture.whenStable();
    const options = element.querySelectorAll(
      '[data-testid="reference-suggestion"]',
    );
    expect([...options].map((option) => words(option))).toEqual([
      '#12 Login fails acme/app Issue',
      '#3 Log helper acme/lib PR',
    ]);
    expect(
      element.querySelector('[data-testid="reference-search-error"]')
        ?.textContent,
    ).toContain('rate limit');
    const key = (name: string) => textarea.press(name);
    key('Enter');
    await fixture.whenStable();
    // With several repositories, #12 could mean more than one item.
    expect(textarea.value).toBe('Fix acme/app#12 ');
    await type('Fix acme/app#12 and #log');
    http
      .expectOne((request) => request.url === '/api/github/references')
      .flush({ results: [summary('acme/lib', 3, 'Log helper')], errors: [] });
    await fixture.whenStable();
    key('Enter');
    await fixture.whenStable();
    expect(textarea.value).toBe('Fix acme/app#12 and acme/lib#3 ');
    expect(sent).toEqual([]);

    // The chips show what the references are.
    await new Promise((resolve) => setTimeout(resolve, 450));
    http.expectOne('/api/github/references/acme/app/12').flush({
      ...summary('acme/app', 12, 'Login fails'),
      body: 'Steps',
      bodyTruncated: false,
      labels: [],
      comments: 2,
      createdAt: null,
      closedAt: null,
      pull: null,
    });
    http
      .expectOne('/api/github/references/acme/lib/3')
      .flush(
        { message: 'Not found' },
        { status: 404, statusText: 'Not Found' },
      );
    await fixture.whenStable();
    const chips = element.querySelectorAll('[data-testid="reference-chip"]');
    expect([...chips].map((chip) => words(chip))).toEqual([
      'acme/app#12 Login fails',
      'acme/lib#3 not found',
    ]);

    // Comments for #12, chosen in its preview.
    (chips[0] as HTMLButtonElement).click();
    await vi.waitFor(() =>
      expect(
        document.querySelector('[data-testid="reference-comments"]'),
      ).not.toBeNull(),
    );
    const comments = document.querySelector(
      '[data-testid="reference-comments"]',
    ) as HTMLInputElement;
    comments.checked = true;
    comments.dispatchEvent(new Event('change'));
    await fixture.whenStable();
    expect(words(chips[0])).toBe('acme/app#12 Login fails +comments');
    const link = document.querySelector(
      '[data-testid="reference-link"]',
    ) as HTMLAnchorElement;
    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noopener noreferrer');

    button('send').click();
    expect(sent.at(-1)?.references).toEqual([
      {
        token: 'acme/app#12',
        repository: 'acme/app',
        number: 12,
        comments: true,
      },
      { token: 'acme/lib#3', repository: 'acme/lib', number: 3 },
    ]);
  });

  it('asks which repository a #12 that several have means', async () => {
    fixture.componentRef.setInput('githubRepositories', [
      'acme/app',
      'acme/lib',
    ]);
    await fixture.whenStable();
    const textarea = new EditorDriver(element);
    textarea.type('Fix #12 and #7', 14);
    await fixture.whenStable();
    // Not yet known which repository it is.
    expect(button('send').disabled).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 450));
    // The # autocomplete looked for "7".
    http
      .expectOne((request) => request.url === '/api/github/references')
      .flush({ results: [], errors: [] });
    const detail = (repository: string, number: number) => ({
      repository,
      number,
      kind: 'pull_request',
      title: `Change in ${repository}`,
      state: 'open',
      draft: false,
      url: `https://github.com/${repository}/pull/${number}`,
      author: null,
      updatedAt: null,
      body: '',
      bodyTruncated: false,
      labels: [],
      comments: 0,
      createdAt: null,
      closedAt: null,
      pull: null,
    });
    const notFound = { status: 404, statusText: 'Not Found' };
    http
      .expectOne('/api/github/references/acme/app/12')
      .flush(detail('acme/app', 12));
    http
      .expectOne('/api/github/references/acme/lib/12')
      .flush(detail('acme/lib', 12));
    http
      .expectOne('/api/github/references/acme/app/7')
      .flush({ message: 'Not found' }, notFound);
    http
      .expectOne('/api/github/references/acme/lib/7')
      .flush(detail('acme/lib', 7));
    await fixture.whenStable();
    // #7 is only in acme/lib; #12 is in both.
    expect(
      [...element.querySelectorAll('[data-testid="reference-chip"]')].map(
        (chip) => words(chip),
      ),
    ).toEqual(['lib#7 Change in acme/lib']);
    const candidates = [
      ...element.querySelectorAll('[data-testid="reference-candidate"]'),
    ] as HTMLButtonElement[];
    expect(candidates.map((candidate) => words(candidate))).toEqual([
      'app#12 Change in acme/app open',
      'lib#12 Change in acme/lib open',
    ]);
    expect(button('send').disabled).toBe(true);

    candidates[1].click();
    await fixture.whenStable();
    expect(textarea.value).toBe('Fix acme/lib#12 and #7');
    // The input keeps the caret, moved with the text.
    expect(textarea.hasFocus()).toBe(true);
    expect(textarea.selectionStart).toBe(14 + 'acme/lib'.length);
    await new Promise((resolve) => setTimeout(resolve, 450));
    await fixture.whenStable();
    expect(button('send').disabled).toBe(false);
    button('send').click();
    expect(sent.at(-1)?.references).toEqual([
      { token: 'acme/lib#12', repository: 'acme/lib', number: 12 },
      { token: '#7', repository: 'acme/lib', number: 7 },
    ]);
  });

  it('formats from the toolbar it shows on demand, remembered', async () => {
    localStorage.removeItem('crm.formattingToolbar');
    const textarea = new EditorDriver(element);
    expect(element.querySelector('[role="toolbar"]')).toBeNull();
    button('toggle-formatting').click();
    await fixture.whenStable();
    expect(button('toggle-formatting').getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(localStorage.getItem('crm.formattingToolbar')).toBe('true');
    textarea.type('Ship it');
    textarea.view.dispatch({ selection: { anchor: 0, head: 4 } });
    button('format-bold').click();
    button('format-bullet').click();
    await fixture.whenStable();
    expect(textarea.value).toBe('- **Ship** it');
    expect(fixture.componentInstance.draft()).toBe('- **Ship** it');
    expect(button('format-bold').title).toBe('Bold (Ctrl+B)');
    button('toggle-formatting').click();
    await fixture.whenStable();
    expect(element.querySelector('[role="toolbar"]')).toBeNull();
    localStorage.removeItem('crm.formattingToolbar');
  });

  it('offers nothing for # without GitHub repositories', async () => {
    const textarea = new EditorDriver(element);
    textarea.type('Fix #1', 6);
    await new Promise((resolve) => setTimeout(resolve, 500));
    http.expectNone((request) => request.url.startsWith('/api/github'));
    button('send').click();
    expect(sent.at(-1)?.references).toEqual([]);
  });
});
