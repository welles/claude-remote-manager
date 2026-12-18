import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TapDetails } from './tap-details';

@Component({
  imports: [TapDetails],
  host: { '(keydown)': 'keys = keys + 1' },
  template: ` <app-tap-details [lines]="['In 1k', 'Out 2k']"
    >3k tokens</app-tap-details
  >`,
})
class Host {
  keys = 0;
}

describe('TapDetails', () => {
  it('opens on a tap, closes on another tap or Esc (keeping Esc to itself)', () => {
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    const button = element.querySelector(
      '[data-tap-details]',
    ) as HTMLButtonElement;
    const card = () => element.querySelector('[data-tap-details-card]');
    expect(button.textContent?.trim()).toBe('3k tokens');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(card()).toBeNull();

    button.click();
    fixture.detectChanges();
    expect(card()?.textContent).toContain('In 1k');
    button.click();
    fixture.detectChanges();
    expect(card()).toBeNull();

    button.click();
    fixture.detectChanges();
    button.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    fixture.detectChanges();
    expect(card()).toBeNull();
    expect(fixture.componentInstance.keys).toBe(0);
    // Closed, Esc goes on (e.g. to close the panel).
    button.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    expect(fixture.componentInstance.keys).toBe(1);
  });
});
