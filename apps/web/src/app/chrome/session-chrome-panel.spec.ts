import { TestBed } from '@angular/core/testing';
import type {
  ChromeAccountBrowsersDto,
  SessionChromeBrowserDto,
} from '@claude-remote-manager/shared-types';
import { Toasts } from '../ui/toasts';
import {
  SessionChromePanel,
  browserRows,
  shortDeviceId,
} from './session-chrome-panel';

const LAPTOP = 'a1b2c3d4-0000-4000-8000-00000000c21e';
const DEVBOX = 'e5f6a7b8-0000-4000-8000-000000007b44';

const account = (
  overrides: Partial<ChromeAccountBrowsersDto> = {},
): ChromeAccountBrowsersDto => ({
  accountId: 'main',
  list: {
    browsers: [
      { deviceId: LAPTOP, name: 'Work laptop', osPlatform: 'Windows' },
      { deviceId: DEVBOX, name: 'Devbox Chrome', osPlatform: 'Linux' },
    ],
    seenAt: new Date(Date.now() - 4 * 60_000).toISOString(),
  },
  paired: null,
  ...overrides,
});

const inUse = (
  overrides: Partial<SessionChromeBrowserDto> = {},
): SessionChromeBrowserDto => ({
  accountId: 'main',
  deviceId: LAPTOP,
  name: 'Work laptop',
  at: new Date().toISOString(),
  ...overrides,
});

describe('SessionChromePanel', () => {
  async function render(
    browsers: ChromeAccountBrowsersDto | null,
    used: SessionChromeBrowserDto | null,
  ): Promise<HTMLElement> {
    const fixture = TestBed.createComponent(SessionChromePanel);
    fixture.componentRef.setInput('account', browsers);
    fixture.componentRef.setInput('inUse', used);
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  }

  const texts = (element: HTMLElement, id: string): string[] =>
    [...element.querySelectorAll(`[data-testid="${id}"]`)].map(
      (node) => node.textContent?.trim() ?? '',
    );

  it('shortens device IDs', () => {
    expect(shortDeviceId(LAPTOP)).toBe('a1b2…c21e');
    expect(shortDeviceId('short')).toBe('short');
  });

  it('marks the browser in use, by ID or else by name', () => {
    const list = account().list?.browsers ?? [];
    expect(browserRows(list, inUse()).map((row) => row.inUse)).toEqual([
      true,
      false,
    ]);
    expect(
      browserRows(list, inUse({ deviceId: null, name: 'Devbox Chrome' })).map(
        (row) => row.inUse,
      ),
    ).toEqual([false, true]);
    // A name that is not unique marks none of them.
    const twins = [
      { deviceId: LAPTOP, name: 'Chrome', osPlatform: null },
      { deviceId: DEVBOX, name: 'Chrome', osPlatform: null },
    ];
    expect(
      browserRows(twins, inUse({ deviceId: null, name: 'Chrome' })).map(
        (row) => [row.deviceId, row.inUse, row.unlisted],
      ),
    ).toEqual([
      [null, true, false],
      [LAPTOP, false, false],
      [DEVBOX, false, false],
    ]);
    // Not in the list: shown first.
    expect(
      browserRows(list, inUse({ deviceId: 'x', name: 'Tablet' }))[0],
    ).toMatchObject({ name: 'Tablet', inUse: true, unlisted: true });
  });

  it('lists the browsers with the one in use', async () => {
    const element = await render(account(), inUse());
    expect(texts(element, 'chrome-browser-name')).toEqual([
      'Work laptop',
      'Devbox Chrome',
    ]);
    expect(texts(element, 'chrome-in-use')).toEqual(['in use']);
    expect(texts(element, 'chrome-seen')[0]).toMatch(/^as of /);
    expect(texts(element, 'chrome-device-id')).toEqual([
      'deviceId a1b2…c21e',
      'deviceId e5f6…7b44',
    ]);
    expect(texts(element, 'chrome-none-used')).toEqual([]);
  });

  it('says when the session used none yet', async () => {
    const element = await render(account(), null);
    expect(texts(element, 'chrome-in-use')).toEqual([]);
    expect(texts(element, 'chrome-none-used')).toHaveLength(1);
  });

  it('says when no browser was connected', async () => {
    const element = await render(
      account({ list: { browsers: [], seenAt: new Date().toISOString() } }),
      null,
    );
    expect(texts(element, 'chrome-none')).toEqual(['No browser connected.']);
  });

  it('shows the remembered browser while there is no list', async () => {
    const element = await render(
      account({
        list: null,
        paired: { deviceId: LAPTOP, name: 'Work laptop' },
      }),
      null,
    );
    expect(texts(element, 'chrome-paired')[0]).toContain('Work laptop');
    expect(texts(element, 'chrome-no-list')).toHaveLength(1);
    expect(texts(element, 'chrome-seen')).toEqual([]);
  });

  it('shows the browser in use besides the one picked last', async () => {
    const element = await render(
      account({
        list: null,
        paired: { deviceId: DEVBOX, name: 'Devbox Chrome' },
      }),
      inUse(),
    );
    expect(texts(element, 'chrome-in-use-only')[0]).toContain('Work laptop');
    expect(texts(element, 'chrome-paired')[0]).toContain('Devbox Chrome');

    // The same browser: shown once, as in use.
    const same = await render(
      account({
        list: null,
        paired: { deviceId: LAPTOP, name: 'Work laptop' },
      }),
      inUse(),
    );
    expect(texts(same, 'chrome-in-use-only')[0]).toContain('Work laptop');
    expect(texts(same, 'chrome-paired')).toEqual([]);
  });

  it('shows the section without anything known', async () => {
    const element = await render(null, null);
    expect(texts(element, 'chrome-no-list')).toHaveLength(1);
  });

  it('copies the full device ID on a tap', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const show = vi.spyOn(TestBed.inject(Toasts), 'show');
    const element = await render(account(), inUse());
    (
      element.querySelector(
        '[data-testid="chrome-device-id"]',
      ) as HTMLButtonElement
    ).click();
    expect(writeText).toHaveBeenCalledWith(LAPTOP);
    await Promise.resolve();
    expect(show).toHaveBeenCalledWith({ title: 'Device ID copied' });
  });
});
