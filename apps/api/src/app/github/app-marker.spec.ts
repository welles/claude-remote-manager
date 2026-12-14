import { APP_MARKER, hasAppMarker, withAppMarker } from './app-marker';

describe('app marker', () => {
  it('appends the marker after a blank line', () => {
    expect(withAppMarker('Fixed in abc123.\n\n')).toBe(
      `Fixed in abc123.\n\n${APP_MARKER}`,
    );
  });

  it('appends it only once', () => {
    const marked = withAppMarker('Done');
    expect(withAppMarker(marked)).toBe(marked);
  });

  it('recognizes marked bodies only', () => {
    expect(hasAppMarker(withAppMarker('Done'))).toBe(true);
    expect(hasAppMarker(`quoted:\n> ${APP_MARKER}\nreply`)).toBe(true);
    expect(hasAppMarker('Done')).toBe(false);
    expect(hasAppMarker('<!-- another tool -->')).toBe(false);
    expect(hasAppMarker('')).toBe(false);
    expect(hasAppMarker(null)).toBe(false);
    expect(hasAppMarker(undefined)).toBe(false);
  });
});
