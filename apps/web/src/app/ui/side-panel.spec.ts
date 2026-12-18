import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AppDialog } from './dialog';
import { AppSidePanel } from './side-panel';

@Component({
  imports: [AppDialog, AppSidePanel],
  template: `<app-side-panel heading="Details" [(open)]="open">
    <button type="button" data-testid="field">Field</button>
    <app-dialog heading="Settings">
      <button type="button" data-testid="in-dialog">Field</button>
    </app-dialog>
  </app-side-panel>`,
})
class Host {
  readonly open = signal(true);
}

describe('AppSidePanel', () => {
  const escape = (element: HTMLElement) =>
    element.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );

  it('closes with Esc, but not when Esc closes a dialog in it', () => {
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    const dialog = element.querySelector('dialog') as HTMLDialogElement;
    // jsdom lacks showModal: the dialog's own fallback.
    dialog.setAttribute('open', '');

    escape(element.querySelector('[data-testid="in-dialog"]') as HTMLElement);
    expect(fixture.componentInstance.open()).toBe(true);

    escape(element.querySelector('[data-testid="field"]') as HTMLElement);
    expect(fixture.componentInstance.open()).toBe(false);
  });
});
