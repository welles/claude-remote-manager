import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type { NewGitHubRepository } from '@claude-remote-manager/shared-types';
import {
  GitHubProjectFields,
  githubTargetComplete,
} from './github-project-fields';

describe('GitHubProjectFields', () => {
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  const render = async (target: NewGitHubRepository | null = null) => {
    const fixture = TestBed.createComponent(GitHubProjectFields);
    fixture.componentRef.setInput('target', target);
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    return {
      component: fixture.componentInstance,
      element,
      toggle: async (testId: string) => {
        element
          .querySelector<HTMLInputElement>(`[data-testid="${testId}"] input`)
          ?.click();
        await fixture.whenStable();
      },
      stable: () => fixture.whenStable(),
    };
  };
  const accounts = [
    { login: 'alice', type: 'User' },
    { login: 'acme', type: 'Organization' },
  ];

  it('is a local project until chosen, then private in the own account', async () => {
    const { component, element, toggle } = await render();
    expect(component.target()).toBeNull();
    expect(
      element.querySelector('[data-testid="github-project-owner"]'),
    ).toBeNull();
    await toggle('github-project');
    expect(githubTargetComplete(component.target())).toBe(false);
    http.expectOne('/api/github/status').flush({ configured: true, accounts });
    expect(component.target()).toEqual({ owner: 'alice', private: true });
    await toggle('github-project-private');
    expect(component.target()).toEqual({ owner: 'alice', private: false });
    await toggle('github-project');
    expect(component.target()).toBeNull();
  });

  it('keeps an earlier choice when shown again', async () => {
    const { component, element, stable } = await render({
      owner: 'acme',
      private: false,
    });
    http.expectOne('/api/github/status').flush({ configured: true, accounts });
    await stable();
    expect(component.target()).toEqual({ owner: 'acme', private: false });
    expect(
      element.querySelector('[data-testid="github-project-owner"]')
        ?.textContent,
    ).toContain('acme');
  });

  it('says why no account can be chosen, and asks again', async () => {
    const { component, element, toggle, stable } = await render();
    await toggle('github-project');
    http.expectOne('/api/github/status').flush({
      configured: true,
      problem: 'gh is not logged in',
      accounts: [],
    });
    await stable();
    expect(element.textContent).toContain('gh is not logged in');
    expect(githubTargetComplete(component.target())).toBe(false);
    await toggle('github-project');
    await toggle('github-project');
    http.expectOne('/api/github/status').flush({ configured: true, accounts });
    await stable();
    expect(element.textContent).not.toContain('gh is not logged in');
    expect(component.target()?.owner).toBe('alice');
  });
});
