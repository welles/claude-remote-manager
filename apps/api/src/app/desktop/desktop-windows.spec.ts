import { parseWindowList, WINDOW_ID } from './desktop-windows';

describe('parseWindowList', () => {
  it('parses wmctrl -lGx and leaves out the desktop and sticky windows', () => {
    const output = [
      '0x02400003  0 0    0    1920 1080 nemo-desktop.Nemo-desktop  host Schreibtisch',
      '0x04000004  0 10   20   1200 800  claude-desktop.Claude  host Claude',
      '0x05000001 -1 0    0    1920 40   cinnamon.Cinnamon  host Panel',
      '0x06000007  1 -5   30   800  600  google-chrome.Google-chrome  host New Tab - Google Chrome',
      '0x07000001  0 0    0    300  200  xterm.XTerm  N/A ',
      'garbage',
    ].join('\n');
    expect(parseWindowList(output, 'host')).toEqual([
      {
        id: '0x04000004',
        title: 'Claude',
        windowClass: 'claude-desktop.Claude',
        workspace: 0,
        x: 10,
        y: 20,
        width: 1200,
        height: 800,
      },
      {
        id: '0x06000007',
        title: 'New Tab - Google Chrome',
        windowClass: 'google-chrome.Google-chrome',
        workspace: 1,
        x: -5,
        y: 30,
        width: 800,
        height: 600,
      },
      {
        id: '0x07000001',
        title: '',
        windowClass: 'xterm.XTerm',
        workspace: 0,
        x: 0,
        y: 0,
        width: 300,
        height: 200,
      },
    ]);
  });

  it('keeps classes and titles with spaces', () => {
    expect(
      parseWindowList(
        '0x08000001  0 0 0 800 600 VirtualBox Manager.VirtualBox Manager  my.box  Oracle VM VirtualBox',
        'my.box',
      ),
    ).toEqual([
      expect.objectContaining({
        windowClass: 'VirtualBox Manager.VirtualBox Manager',
        title: 'Oracle VM VirtualBox',
      }),
    ]);
  });

  it('cannot tell a foreign host from a class with spaces when the title names this host', () => {
    // wmctrl's columns are ambiguous here: class `xterm.XTerm`, client host
    // `other`, title `ssh box now` reads like a class with spaces up to this
    // host's name. Only the labels suffer; the id stays right. Accepted:
    // windows of other client hosts on the desktop are rare.
    expect(
      parseWindowList('0x1 0 0 0 800 600 xterm.XTerm other ssh box now', 'box'),
    ).toEqual([
      expect.objectContaining({
        id: '0x1',
        windowClass: 'xterm.XTerm other ssh',
        title: 'now',
      }),
    ]);
  });

  it('accepts only window ids', () => {
    expect(WINDOW_ID.test('0x04000004')).toBe(true);
    expect(WINDOW_ID.test('0x04000004; rm')).toBe(false);
    expect(WINDOW_ID.test('-a')).toBe(false);
  });
});
