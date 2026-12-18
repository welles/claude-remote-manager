import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type {
  AccountDto,
  AccountLimits,
  AgentEngineId,
} from '@claude-remote-manager/shared-types';
import { accountDto } from '../accounts/testing/accounts';
import { flushEngines } from '../engines/testing/engines';
import { WEBSOCKET_FACTORY } from '../sessions/session-socket';
import {
  FakeWebSocket,
  fakeWebSocketFactory,
} from '../sessions/testing/fake-websocket';
import { LimitsIndicator } from './limits-indicator';

const limits = (accountId: string, utilization: number): AccountLimits => ({
  accountId,
  windows: [
    {
      type: 'five_hour',
      label: null,
      status: 'allowed',
      utilization,
      resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
      source: 'usage',
      updatedAt: new Date().toISOString(),
    },
  ],
  subscriptionType: null,
  updatedAt: new Date().toISOString(),
});

describe('LimitsIndicator', () => {
  let http: HttpTestingController;

  beforeEach(async () => {
    FakeWebSocket.instances = [];
    await TestBed.configureTestingModule({
      imports: [LimitsIndicator],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: WEBSOCKET_FACTORY, useValue: fakeWebSocketFactory },
      ],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  const render = async (engines: AgentEngineId[], accounts: AccountDto[]) => {
    const fixture = TestBed.createComponent(LimitsIndicator);
    fixture.detectChanges();
    http.expectOne('/api/limits').flush({
      accounts: accounts.map((account) => account.limits),
    });
    http.expectOne('/api/accounts').flush({ accounts });
    flushEngines(http, ...engines);
    await fixture.whenStable();
    fixture.detectChanges();
    return [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll(
        '[data-testid="limits"]',
      ),
    ].map((chip) => ({
      text: [...chip.children]
        .map((child) => child.textContent?.trim())
        .filter(Boolean)
        .join(' '),
      label: chip.getAttribute('aria-label'),
    }));
  };

  const claude = accountDto({ limits: limits('main', 40) });
  const chatgpt = accountDto({
    id: 'gpt',
    provider: 'chatgpt',
    name: 'ChatGPT',
    limits: limits('gpt', 80),
  });

  it('names the only account', async () => {
    const chips = await render(['claude-code'], [claude]);
    expect(chips).toEqual([
      {
        text: 'Claude 5h 40%',
        label: expect.stringMatching(/^Claude plan limits: .* 40%, resets in/),
      },
    ]);
  });

  it('shows a pill for every logged-in account of each provider', async () => {
    const second = accountDto({
      id: 'work',
      name: 'Work',
      position: 1,
      isDefault: false,
      limits: limits('work', 100),
    });
    const loggedOut = accountDto({
      id: 'old',
      name: 'Old',
      position: 2,
      isDefault: false,
      loggedIn: false,
      limits: limits('old', 10),
    });
    const other = accountDto({
      id: 'gpt-2',
      provider: 'chatgpt',
      name: 'Second',
      position: 1,
      isDefault: false,
      limits: limits('gpt-2', 5),
    });
    const chips = await render(
      ['claude-code', 'codex'],
      [claude, second, loggedOut, chatgpt, other],
    );
    expect(chips.map((chip) => chip.text)).toEqual([
      'Claude 5h 40%',
      'Work 5h 100%',
      'ChatGPT 5h 80%',
      'Second 5h 5%',
    ]);
    expect(chips[3].label).toMatch(/^Second plan limits: .* 5%/);
  });

  it('keeps accounts whose login is not checked yet', async () => {
    const chips = await render(
      ['claude-code'],
      [accountDto({ loggedIn: null, limits: limits('main', 40) })],
    );
    expect(chips.map((chip) => chip.text)).toEqual(['Claude 5h 40%']);
  });

  it('shows no pill while every account is logged out', async () => {
    const chips = await render(
      ['claude-code'],
      [accountDto({ loggedIn: false, limits: limits('main', 40) })],
    );
    expect(chips).toEqual([]);
  });

  it('shows the default account unnamed until the accounts are known', async () => {
    const fixture = TestBed.createComponent(LimitsIndicator);
    fixture.detectChanges();
    http.expectOne('/api/limits').flush({ accounts: [limits('main', 40)] });
    flushEngines(http, 'claude-code');
    fixture.detectChanges();
    const chip = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="limits"]',
    );
    expect(chip?.textContent?.replace(/\s+/g, ' ').trim()).toBe('5h 40%');
    http.expectOne('/api/accounts').flush({ accounts: [] });
  });

  it('leaves out providers whose engine the server does not have', async () => {
    const chips = await render(['claude-code'], [claude, chatgpt]);
    expect(chips.map((chip) => chip.text)).toEqual(['Claude 5h 40%']);
  });
});
