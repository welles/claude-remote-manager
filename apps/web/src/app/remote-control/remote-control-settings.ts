import { Component, inject, signal, type OnInit } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import {
  MatSlideToggleModule,
  type MatSlideToggleChange,
} from '@angular/material/slide-toggle';
import { errorMessage } from '../repositories/repositories-api';
import { RemoteControlApi } from './remote-control-api';

/** The switch for Remote Control on the Settings page. */
@Component({
  selector: 'app-remote-control-settings',
  host: { class: 'flex flex-col gap-3' },
  imports: [MatButtonModule, MatSlideToggleModule],
  template: `
    <p class="m-0 text-on-surface-variant">
      Shows the Claude Code sessions your Claude accounts can reach on other
      machines (started with <code>claude --remote-control</code> or
      <code>/remote-control</code>) in the session list: read along and send
      messages. The app stores nothing of them.
    </p>
    <p class="m-0 text-on-surface-variant">
      For this it reads the accounts' claude.ai logins and uses an interface
      Anthropic does not document: it may stop working at any time, and
      Anthropic's terms may not allow it.
    </p>
    @if (enabled() !== null) {
      <mat-slide-toggle
        [checked]="enabled()"
        [disabled]="busy()"
        (change)="save($event)"
        data-testid="remote-control-toggle"
        >Show Remote Control sessions</mat-slide-toggle
      >
    }
    @if (error(); as text) {
      <p class="m-0 text-error" role="alert">{{ text }}</p>
      @if (enabled() === null) {
        <button matButton type="button" class="self-start" (click)="load()">
          Retry
        </button>
      }
    }
  `,
})
export class RemoteControlSettingsCard implements OnInit {
  private readonly api = inject(RemoteControlApi);

  protected readonly enabled = signal<boolean | null>(null);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);

  ngOnInit(): void {
    this.load();
  }

  protected load(): void {
    this.error.set(null);
    this.api.settings().subscribe({
      next: ({ enabled }) => this.enabled.set(enabled),
      error: (error: unknown) =>
        this.error.set(errorMessage(error, 'The setting could not be loaded.')),
    });
  }

  protected save(change: MatSlideToggleChange): void {
    const enabled = change.checked;
    this.busy.set(true);
    this.error.set(null);
    this.api.updateSettings({ enabled }).subscribe({
      next: (settings) => {
        this.busy.set(false);
        this.enabled.set(settings.enabled);
      },
      error: (error: unknown) => {
        this.busy.set(false);
        change.source.checked = !enabled;
        this.error.set(errorMessage(error, 'The setting could not be saved.'));
      },
    });
  }
}
