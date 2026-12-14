import { join } from 'node:path';
import { ProcessLauncher, type ProcessRole } from '../common/process-isolation';
import { GitService } from './git.service';
import {
  commitFile,
  createOrigin,
  git,
  gitSandbox,
} from './testing/git-fixtures';

/**
 * A launcher that runs everything as the current user
 * but records in which role each git command runs.
 */
class RecordingLauncher extends ProcessLauncher {
  readonly calls: { role: ProcessRole; args: string[] }[] = [];
  constructor() {
    super({});
  }
  override command(
    role: ProcessRole,
    command: string,
    args: readonly string[],
  ) {
    const gitArgs = args.filter(
      (arg) => arg !== '-c' && arg !== 'core.hooksPath=/dev/null',
    );
    this.calls.push({ role, args: gitArgs });
    return super.command(role, command, args);
  }
  roleOf(subcommand: string): ProcessRole[] {
    return this.calls
      .filter(
        (call) => call.args.find((arg) => !arg.startsWith('-')) === subcommand,
      )
      .map((call) => call.role);
  }
}

describe('who runs which git command', () => {
  let sandbox: ReturnType<typeof gitSandbox>;
  let launcher: RecordingLauncher;
  let service: GitService;
  let origin: string;
  let mirror: string;

  beforeEach(async () => {
    sandbox = gitSandbox();
    launcher = new RecordingLauncher();
    service = new GitService(launcher);
    origin = join(sandbox.dir, 'origin');
    await createOrigin(origin);
    mirror = join(sandbox.dir, 'repos', 'acme', 'app');
    await service.updateMirror(mirror, origin);
  });
  afterEach(() => sandbox.cleanup());

  it('clones as the API (hardlinks), works in the clone in the session role', async () => {
    launcher.calls.length = 0;
    const path = join(sandbox.dir, 'sessions', 's', 'acme', 'app');
    await service.createSessionClone({
      mirrorPath: mirror,
      path,
      remoteUrl: origin,
      branch: 'claude/s',
      baseCommit: await service.branchCommit(mirror, 'main'),
    });
    expect(launcher.roleOf('clone')).toEqual(['api']);
    expect(launcher.roleOf('checkout')).toEqual(['session']);
    expect(launcher.roleOf('config')).toEqual(['session']);
    launcher.calls.length = 0;
    await service.configureClone(path, {
      identity: { name: 'A', email: 'a@example.com' },
    });
    expect(new Set(launcher.calls.map((call) => call.role))).toEqual(
      new Set(['session']),
    );
  });

  it('pushes from the mirror as the API after the session role bundled the branch', async () => {
    const path = join(sandbox.dir, 'sessions', 's', 'acme', 'app');
    await service.createSessionClone({
      mirrorPath: mirror,
      path,
      remoteUrl: origin,
      branch: 'claude/s',
      baseCommit: await service.branchCommit(mirror, 'main'),
    });
    const base = await git(path, 'rev-parse', 'HEAD');
    await commitFile(path, 'x.txt', 'x');
    launcher.calls.length = 0;
    await service.pushSessionBranch({
      mirrorPath: mirror,
      clonePath: path,
      branch: 'claude/s',
      baseCommit: base,
      auth: async () => null,
    });
    expect(launcher.roleOf('bundle')).toEqual(['session']);
    expect(launcher.roleOf('push')).toEqual(['api']);
    // The API's fetch reads the bundle file, never the session's repository.
    const fetches = launcher.calls.filter((call) =>
      call.args.includes('fetch'),
    );
    expect(fetches.every((call) => call.role === 'api')).toBe(true);
    expect(
      fetches.flatMap((call) => call.args).some((arg) => arg.startsWith(path)),
    ).toBe(false);
  });
});
