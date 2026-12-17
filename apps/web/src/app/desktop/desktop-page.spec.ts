import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { DesktopStatusDto } from '@claude-remote-manager/shared-types';
import { DesktopPage } from './desktop-page';
import { DESKTOP_SOCKET_FACTORY, NOVNC_LOADER } from './novnc-loader';

/** noVNC's RFB client, recording what the page does with it. */
class FakeRfb extends EventTarget {
  static instances: FakeRfb[] = [];
  viewOnly = false;
  focusOnClick = true;
  clipViewport = false;
  dragViewport = false;
  scaleViewport = false;
  resizeSession = false;
  showDotCursor = false;
  background = '';
  qualityLevel = 6;
  compressionLevel = 2;
  disconnected = false;
  keys: number[] = [];
  constructor(
    readonly target: HTMLElement,
    readonly socket: FakeSocket,
  ) {
    super();
    FakeRfb.instances.push(this);
  }
  disconnect(): void {
    this.disconnected = true;
  }
  sendKey(keysym: number): void {
    this.keys.push(keysym);
  }
}

class FakeSocket extends EventTarget {
  constructor(readonly url: string) {
    super();
  }
  /** The server closes, then noVNC reports the end. */
  serverClose(rfb: FakeRfb, code: number, reason: string): void {
    const event = new Event('close') as Event & {
      code: number;
      reason: string;
    };
    Object.assign(event, { code, reason });
    this.dispatchEvent(event);
    rfb.dispatchEvent(new Event('disconnect'));
  }
}

const AVAILABLE: DesktopStatusDto = {
  configured: true,
  available: true,
  reason: null,
  display: ':10',
  chrome: { running: true },
};

describe('DesktopPage', () => {
  let http: HttpTestingController;
  let loader: () => Promise<unknown>;

  beforeEach(async () => {
    FakeRfb.instances = [];
    loader = () => Promise.resolve(FakeRfb);
    await TestBed.configureTestingModule({
      imports: [DesktopPage],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: NOVNC_LOADER, useValue: () => loader() },
        {
          provide: DESKTOP_SOCKET_FACTORY,
          useValue: (url: string) => new FakeSocket(url),
        },
      ],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  async function open(status: DesktopStatusDto) {
    const fixture = TestBed.createComponent(DesktopPage);
    http.expectOne('/api/desktop').flush(status);
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    await fixture.whenStable();
    return { fixture, element: fixture.nativeElement as HTMLElement };
  }

  it('says when the server has no desktop, without connecting', async () => {
    const { element } = await open({
      configured: false,
      available: false,
      reason: 'none',
      display: null,
      chrome: null,
    });
    expect(element.querySelector('[data-testid="desktop-off"]')).not.toBeNull();
    expect(FakeRfb.instances).toHaveLength(0);
  });

  it('says why the desktop cannot be shown', async () => {
    const { element } = await open({
      ...AVAILABLE,
      available: false,
      reason: 'The desktop is not running',
    });
    expect(
      element.querySelector('[data-testid="desktop-unavailable"]')?.textContent,
    ).toContain('The desktop is not running');
    expect(FakeRfb.instances).toHaveLength(0);
  });

  it('connects once, fitted, to the stream of the app', async () => {
    await open(AVAILABLE);
    expect(FakeRfb.instances).toHaveLength(1);
    const [rfb] = FakeRfb.instances;
    expect(rfb.socket.url).toMatch(/^wss?:\/\/[^/]+\/api\/desktop\/vnc$/);
    expect(rfb.scaleViewport).toBe(true);
    expect(rfb.clipViewport).toBe(false);
  });

  it('shows the reason of a refusal and looks at the desktop again', async () => {
    const { fixture, element } = await open(AVAILABLE);
    const [rfb] = FakeRfb.instances;
    rfb.socket.serverClose(rfb, 4409, 'x11vnc ended at the start');
    http.expectOne('/api/desktop').flush(AVAILABLE);
    await fixture.whenStable();
    expect(element.textContent).toContain('x11vnc ended at the start');
  });

  it('reconnects with a single new client', async () => {
    const { fixture, element } = await open(AVAILABLE);
    const [first] = FakeRfb.instances;
    (
      element.querySelector(
        '[data-testid="desktop-reconnect"]',
      ) as HTMLButtonElement
    ).click();
    expect(first.disconnected).toBe(true);
    http.expectOne('/api/desktop').flush(AVAILABLE);
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    await fixture.whenStable();
    expect(FakeRfb.instances).toHaveLength(2);
  });

  it('says so when the viewer cannot be loaded', async () => {
    loader = () => Promise.reject(new Error('chunk missing'));
    const { fixture, element } = await open(AVAILABLE);
    await fixture.whenStable();
    expect(element.textContent).toContain(
      'The desktop viewer could not be loaded.',
    );
    expect(FakeRfb.instances).toHaveLength(0);
  });
});
