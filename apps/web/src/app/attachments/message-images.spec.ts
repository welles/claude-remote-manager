import { TestBed } from '@angular/core/testing';
import { formatSize } from './attachment-drafts';
import { MessageImages } from './message-images';

describe('MessageImages', () => {
  it('shows images as thumbnails and files as downloads', async () => {
    const fixture = TestBed.createComponent(MessageImages);
    fixture.componentRef.setInput('attachments', [
      { id: 'a1', name: 'shot.png', mediaType: 'image/png', size: 4 },
      {
        id: 'f1',
        name: 'Q3.xlsx',
        mediaType: 'application/vnd.ms-excel',
        size: 14_400,
        kind: 'file',
      },
    ]);
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const images = element.querySelectorAll('[data-testid="message-image"]');
    expect(images).toHaveLength(1);
    expect(images[0].querySelector('img')?.getAttribute('src')).toBe(
      '/api/attachments/a1',
    );
    const file = element.querySelector(
      '[data-testid="message-file"]',
    ) as HTMLAnchorElement;
    expect(file.getAttribute('href')).toBe('/api/attachments/f1');
    expect(file.getAttribute('download')).toBe('Q3.xlsx');
    expect(file.textContent).toContain('Q3.xlsx');
    expect(file.textContent).toContain('14 KB');
  });

  it('formats sizes', () => {
    expect(formatSize(812)).toBe('812 B');
    expect(formatSize(14_400)).toBe('14 KB');
    expect(formatSize(3_100_000)).toBe('3.1 MB');
    expect(formatSize(100_000_000)).toBe('100.0 MB');
  });
});
