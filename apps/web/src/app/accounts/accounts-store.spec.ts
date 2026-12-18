import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { WEBSOCKET_FACTORY } from '../sessions/session-socket';
import {
  FakeWebSocket,
  fakeWebSocketFactory,
} from '../sessions/testing/fake-websocket';
import { AccountsStore } from './accounts-store';
import { accountDto } from './testing/accounts';

describe('AccountsStore', () => {
  let http: HttpTestingController;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: WEBSOCKET_FACTORY, useValue: fakeWebSocketFactory },
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    http.verify();
    vi.useRealTimers();
  });

  it('loads the accounts again after a reconnect', () => {
    const store = TestBed.inject(AccountsStore);
    store.start();
    http.expectOne('/api/accounts').flush({ accounts: [accountDto()] });
    const first = FakeWebSocket.last;
    // The first connection: the list is fresh already.
    first.open();
    http.expectNone('/api/accounts');
    // A change missed while the connection was down comes with the list.
    first.close();
    vi.advanceTimersByTime(1000);
    FakeWebSocket.last.open();
    const changed = { ...accountDto(), name: 'Changed' };
    http.expectOne('/api/accounts').flush({ accounts: [changed] });
    expect(store.ofProvider('claude')[0].name).toBe('Changed');
  });
});
