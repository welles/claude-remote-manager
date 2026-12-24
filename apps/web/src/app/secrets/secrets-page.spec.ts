import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { SecretDto } from '@claude-remote-manager/shared-types';
import { SecretsPage } from './secrets-page';

const secret = (overrides: Partial<SecretDto> = {}): SecretDto => ({
  id: 's1',
  name: 'API_TOKEN',
  description: 'Payments sandbox',
  length: 12,
  sessions: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

describe('SecretsPage', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [SecretsPage],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
      ],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  const settle = async (fixture: ComponentFixture<SecretsPage>) => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };

  const render = async (secrets: SecretDto[]) => {
    const fixture = TestBed.createComponent(SecretsPage);
    fixture.detectChanges();
    http.expectOne('/api/secrets').flush({ secrets });
    await settle(fixture);
    return { fixture, element: fixture.nativeElement as HTMLElement };
  };

  const type = (element: HTMLElement, testId: string, value: string) => {
    const field = element.querySelector<HTMLInputElement>(
      `[data-testid="${testId}"]`,
    );
    if (!field) {
      throw new Error(`${testId} not found`);
    }
    field.value = value;
    field.dispatchEvent(new Event('input'));
  };

  const click = (element: HTMLElement, testId: string) => {
    const button = element.querySelector<HTMLElement>(
      `[data-testid="${testId}"]`,
    );
    if (!button) {
      throw new Error(`${testId} not found`);
    }
    button.click();
  };

  it('lists secrets with their descriptions, never values', async () => {
    const { element } = await render([
      secret({ sessions: [{ id: 'x', title: 'One', archived: false }] }),
    ]);
    const item = element.querySelector('[data-testid="secret"]');
    expect(item?.textContent).toContain('API_TOKEN');
    expect(item?.textContent).toContain('Payments sandbox');
    expect(item?.textContent).toContain('12 characters');
    expect(item?.textContent).toContain('given to 1 session');
  });

  it('creates a secret', async () => {
    const { fixture, element } = await render([]);
    expect(element.textContent).toContain('No secrets yet.');
    click(element, 'new-secret');
    await settle(fixture);
    type(element, 'secret-name', 'CF_TOKEN');
    type(element, 'secret-description', 'Cloudflare');
    type(element, 'secret-value', 'tok-123');
    await settle(fixture);
    click(element, 'secret-save');
    const request = http.expectOne({ method: 'POST', url: '/api/secrets' });
    expect(request.request.body).toEqual({
      name: 'CF_TOKEN',
      description: 'Cloudflare',
      value: 'tok-123',
    });
    request.flush(secret({ id: 's2', name: 'CF_TOKEN' }));
    http
      .expectOne('/api/secrets')
      .flush({ secrets: [secret({ id: 's2', name: 'CF_TOKEN' })] });
    await settle(fixture);
    expect(element.querySelector('[data-testid="secret-editor"]')).toBeNull();
    expect(element.textContent).toContain('CF_TOKEN');
  });

  it('does not save an invalid name or an empty value', async () => {
    const { fixture, element } = await render([]);
    click(element, 'new-secret');
    await settle(fixture);
    type(element, 'secret-name', '1BAD');
    await settle(fixture);
    click(element, 'secret-save');
    await settle(fixture);
    expect(element.textContent).toContain('Use letters, digits and _');
    expect(element.textContent).toContain('A value is required');
  });

  it('keeps the stored value of an existing secret unless replaced', async () => {
    const { fixture, element } = await render([secret()]);
    click(element, 'secret-open');
    await settle(fixture);
    expect(element.textContent).toContain('Set (12 characters)');
    expect(element.querySelector('[data-testid="secret-value"]')).toBeNull();
    type(element, 'secret-description', 'Live');
    await settle(fixture);
    click(element, 'secret-save');
    const keep = http.expectOne({ method: 'PUT', url: '/api/secrets/s1' });
    expect(keep.request.body).toEqual({
      name: 'API_TOKEN',
      description: 'Live',
    });
    keep.flush(secret({ description: 'Live' }));
    http.expectOne('/api/secrets').flush({ secrets: [secret()] });
    await settle(fixture);

    click(element, 'secret-open');
    await settle(fixture);
    click(element, 'secret-replace');
    await settle(fixture);
    type(element, 'secret-value', 'new-value');
    await settle(fixture);
    click(element, 'secret-save');
    const replace = http.expectOne({ method: 'PUT', url: '/api/secrets/s1' });
    expect(replace.request.body).toMatchObject({ value: 'new-value' });
    replace.flush(secret());
    http.expectOne('/api/secrets').flush({ secrets: [secret()] });
  });

  const deleteDialog = () =>
    document.querySelector('[data-testid="secret-delete-dialog"]');
  const confirmButton = () =>
    document.querySelector(
      '[data-testid="secret-delete-confirm"]',
    ) as HTMLButtonElement;

  it('names the sessions that block deleting', async () => {
    const { fixture, element } = await render([
      secret({ sessions: [{ id: 'y', title: 'Two', archived: false }] }),
    ]);
    click(element, 'secret-delete');
    await settle(fixture);
    expect(deleteDialog()?.textContent).toContain('Two');
    // Read again: archived meanwhile, and another session received it.
    http.expectOne({ method: 'GET', url: '/api/secrets/s1' }).flush(
      secret({
        sessions: [
          { id: 'x', title: 'One', archived: false },
          { id: 'y', title: 'Two', archived: true },
        ],
      }),
    );
    await settle(fixture);
    expect(deleteDialog()?.textContent).toContain('One');
    expect(deleteDialog()?.textContent).not.toContain('Two');
    expect(confirmButton().disabled).toBe(true);
  });

  it('lets the server decide when the sessions cannot be read again', async () => {
    const { fixture, element } = await render([
      secret({ sessions: [{ id: 'x', title: 'One', archived: false }] }),
    ]);
    click(element, 'secret-delete');
    await settle(fixture);
    expect(confirmButton().disabled).toBe(true);
    http
      .expectOne({ method: 'GET', url: '/api/secrets/s1' })
      .flush('', { status: 500, statusText: 'Error' });
    await settle(fixture);
    expect(confirmButton().disabled).toBe(false);
  });

  it('deletes a secret only archived sessions received', async () => {
    const { fixture, element } = await render([
      secret({ sessions: [{ id: 'x', title: 'One', archived: true }] }),
    ]);
    click(element, 'secret-delete');
    http
      .expectOne({ method: 'GET', url: '/api/secrets/s1' })
      .flush('', { status: 500, statusText: 'Error' });
    await settle(fixture);
    expect(deleteDialog()?.textContent).toContain('An archived session');
    expect(confirmButton().disabled).toBe(false);
    confirmButton().click();
    http
      .expectOne({ method: 'DELETE', url: '/api/secrets/s1' })
      .flush(
        { message: 'The secret was kept: read-only' },
        { status: 409, statusText: 'Conflict' },
      );
    await settle(fixture);
    expect(
      document.querySelector('[data-testid="secret-delete-error"]')
        ?.textContent,
    ).toContain('The secret was kept');
    confirmButton().click();
    http
      .expectOne({ method: 'DELETE', url: '/api/secrets/s1' })
      .flush(null, { status: 204, statusText: 'No Content' });
    await settle(fixture);
    expect(element.querySelector('[data-testid="secret"]')).toBeNull();
  });
});
