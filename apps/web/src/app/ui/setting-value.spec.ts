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
      element,
      value: element.querySelector('[data-setting-value]') as HTMLElement,
    };
  };

  it('shows the value alone when it is the default', () => {
    const { element, value } = render({ value: 'Opus 5.5' });
    expect(element.textContent?.trim()).toBe('Opus 5.5');
    expect(value.classList).not.toContain('override-mark');
    // No empty title: it would hide an ancestor's.
    expect(value.hasAttribute('title')).toBe(false);
  });

  it('marks a value of its own and names the default', () => {
    const { element, value } = render({
      value: 'Haiku',
      fallback: 'Opus 5.5',
      hint: 'claude-haiku-5-5',
    });
    expect(value.classList).toContain('override-mark');
    expect(value.getAttribute('title')).toBe(
      'claude-haiku-5-5\nChosen for this session; default: Opus 5.5',
    );
    expect(element.querySelector('.sr-only')?.textContent).toBe(
      '(Chosen for this session; default: Opus 5.5)',
    );
  });

  it('marks a value of its own also while the default is unknown', () => {
    const { element, value } = render({ value: 'Haiku', fallback: '' });
    expect(value.classList).toContain('override-mark');
    expect(value.getAttribute('title')).toBe('Chosen for this session');
    expect(element.querySelector('.sr-only')?.textContent).toBe(
      '(Chosen for this session)',
    );
  });
});
