import { TestBed } from '@angular/core/testing';
import { SettingValue } from './setting-value';

describe('SettingValue', () => {
  const render = (inputs: Record<string, string | null>) => {
    const fixture = TestBed.createComponent(SettingValue);
    for (const [name, value] of Object.entries(inputs)) {
      fixture.componentRef.setInput(name, value);
    }
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    return {
      fixture,
      element,
      value: element.querySelector('[data-setting-value]') as HTMLElement,
      button: element.querySelector<HTMLButtonElement>('[data-tap-details]'),
    };
  };

  it('shows the value alone when it is the default', () => {
    const { element, value, button } = render({ value: 'Opus 5.5' });
    expect(element.textContent?.trim()).toBe('Opus 5.5');
    expect(value.classList).not.toContain('override-mark');
    // Nothing more to show: no button, no title.
    expect(button).toBeNull();
    expect(element.querySelector('[title]')).toBeNull();
  });

  it('marks a value of its own and shows hint and default on a tap', () => {
    const { fixture, element, value, button } = render({
      value: 'Haiku',
      fallback: 'Opus 5.5',
      hint: 'claude-haiku-5-5',
    });
    expect(value.classList).toContain('override-mark');
    expect(button?.getAttribute('title')).toBe(
      'claude-haiku-5-5\nChosen for this session; default: Opus 5.5',
    );
    expect(element.querySelector('.sr-only')?.textContent).toBe(
      '(Chosen for this session; default: Opus 5.5)',
    );
    expect(element.querySelector('[data-tap-details-card]')).toBeNull();

    button?.click();
    fixture.detectChanges();
    const card = element.querySelector('[data-tap-details-card]');
    expect(
      [...(card?.children ?? [])].map((line) => line.textContent?.trim()),
    ).toEqual([
      'claude-haiku-5-5',
      'Chosen for this session; default: Opus 5.5',
    ]);
    expect(button?.getAttribute('aria-expanded')).toBe('true');
  });

  it('marks a value of its own also while the default is unknown', () => {
    const { element, value, button } = render({ value: 'Haiku', fallback: '' });
    expect(value.classList).toContain('override-mark');
    expect(button?.getAttribute('title')).toBe('Chosen for this session');
    expect(element.querySelector('.sr-only')?.textContent).toBe(
      '(Chosen for this session)',
    );
  });
});
