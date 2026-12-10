import type { AppConfig } from '../config/app-config';
import type { GitService } from '../git/git.service';
import type { ShownFilesService } from '../shown-files/shown-files.service';
import { SessionAgentSupportService } from './session-agent-support';
import type { SessionGitService } from './session-git.service';
import type { SessionGitHubTokensService } from './session-github-tokens.service';
import type { SessionRecord } from './session.repository';
import { SessionTokens } from './session-tokens';

const SESSION = '5b2c1d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e';

describe('GitHub token environment of session processes', () => {
  const record = (github: boolean) =>
    ({
      id: SESSION,
      directories: [
        {
          path: '/nonexistent/clone',
          kind: 'clone',
          state: 'ready',
          repositoryId: null,
          repositoryGitHub: github,
        },
      ],
    }) as unknown as SessionRecord;

  const support = (separated: boolean) => {
    const processTokens = new SessionTokens();
    const released: string[] = [];
    const tokens = {
      processTokens,
      release: (id: string) => {
        released.push(id);
        processTokens.revoke(id);
      },
    } as unknown as SessionGitHubTokensService;
    const service = new SessionAgentSupportService(
      {
        internalApiUrl: 'http://127.0.0.1:8080',
        memoryDir: '/nonexistent',
      } as AppConfig,
      {} as SessionGitService,
      { launcher: { separated } } as unknown as GitService,
      {} as ShownFilesService,
      undefined,
      undefined,
      tokens,
    );
    return { service, processTokens, released };
  };

  it('sends git through the API’s proxy and gives gh the helper in the container', async () => {
    const { service, processTokens, released } = support(true);
    const { env } = await service.prepare(record(true));
    const proxy = 'http://127.0.0.1:8080/api/git/';
    expect(env).toEqual({
      CRM_API_URL: 'http://127.0.0.1:8080',
      CRM_SESSION_TOKEN: expect.stringMatching(/^crm_/),
      GIT_CONFIG_COUNT: '6',
      // git reaches GitHub only through the proxy and holds no token.
      GIT_CONFIG_KEY_0: `url.${proxy}github.com/.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/',
      GIT_CONFIG_KEY_1: `http.${proxy}.extraHeader`,
      GIT_CONFIG_VALUE_1: `Authorization: Bearer ${env['CRM_SESSION_TOKEN']}`,
      GIT_CONFIG_KEY_2: 'credential.https://github.com.helper',
      GIT_CONFIG_VALUE_2: '',
      GIT_CONFIG_KEY_3: `credential.${proxy}.helper`,
      GIT_CONFIG_VALUE_3: '',
      GIT_CONFIG_KEY_4: `url.${proxy}github.com/.insteadOf`,
      GIT_CONFIG_VALUE_4: 'git@github.com:',
      GIT_CONFIG_KEY_5: `url.${proxy}github.com/.insteadOf`,
      GIT_CONFIG_VALUE_5: 'ssh://git@github.com/',
    });
    expect(processTokens.resolve(env['CRM_SESSION_TOKEN'])).toBe(SESSION);
    // A new process: the earlier process's token stops working.
    const next = await service.prepare(record(true));
    expect(processTokens.resolve(env['CRM_SESSION_TOKEN'])).toBeNull();
    expect(processTokens.resolve(next.env['CRM_SESSION_TOKEN'])).toBe(SESSION);
    service.released(SESSION);
    expect(released.at(-1)).toBe(SESSION);
    expect(processTokens.resolve(next.env['CRM_SESSION_TOKEN'])).toBeNull();
  });

  it('gives nothing without GitHub repositories or outside the container', async () => {
    expect((await support(true).service.prepare(record(false))).env).toEqual(
      {},
    );
    expect((await support(false).service.prepare(record(true))).env).toEqual(
      {},
    );
  });
});
