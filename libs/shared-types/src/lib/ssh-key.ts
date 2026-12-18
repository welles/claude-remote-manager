/**
 * The SSH key of the user the API runs as (`~/.ssh/id_ed25519`), for git
 * over SSH and the home network. Response of `GET /api/ssh-key`.
 */
export interface SshKeyDto {
  /** Where the private key is (or would be created). */
  path: string;
  exists: boolean;
  /** The public key (`ssh-ed25519 AAAA… comment`), to add on devices. */
  publicKey: string | null;
  /** `SHA256:…`, as `ssh-keygen -l` and GitHub show it. */
  fingerprint: string | null;
  /**
   * Whether GitHub has the key for the owner's account; `null` when it
   * could not be asked (see `gitHubProblem`) or there is no key.
   */
  onGitHub: boolean | null;
  /**
   * `~/.ssh/known_hosts` knows github.com, so that git over SSH asks
   * nothing; "Add to GitHub" adds GitHub's published host keys.
   */
  gitHubTrusted: boolean;
  /** Why GitHub could not be asked, e.g. a missing scope. */
  gitHubProblem: string | null;
}
