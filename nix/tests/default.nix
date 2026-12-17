# Flake checks: the package, a NixOS VM test of the module, and evaluation
# checks of the module's assertions.
{
  self,
  nixpkgs,
  pkgs,
  system,
}:
let
  inherit (nixpkgs) lib;
  vmTest = import ./vm.nix { inherit self pkgs lib; };

  # Evaluates a configuration with the module and returns the messages of
  # the failed assertions.
  failedAssertions =
    settings:
    let
      eval = nixpkgs.lib.nixosSystem {
        inherit system;
        modules = [
          self.nixosModules.default
          {
            boot.loader.grub.enable = false;
            fileSystems."/" = {
              device = "/dev/null";
              fsType = "ext4";
            };
            system.stateVersion = "26.05";
            users.users.alice.isNormalUser = true;
            services.claude-remote-manager = {
              enable = true;
              user = "alice";
            }
            // settings;
          }
        ];
      };
    in
    {
      messages = map (a: a.message) (lib.filter (a: !a.assertion) eval.config.assertions);
      builds = (builtins.tryEval eval.config.system.build.toplevel.drvPath).success;
      inherit (eval.config.systemd.services.claude-remote-manager) environment;
    };

  expectFailure =
    name: settings: expected:
    let
      result = failedAssertions settings;
      found = lib.any (m: lib.hasInfix expected m) result.messages;
    in
    pkgs.runCommand "claude-remote-manager-eval-${name}" { } (
      if found && !result.builds then
        ''
          echo "refused as expected: ${expected}" > $out
        ''
      else
        throw "configuration ${name} was not refused with '${expected}' (messages: ${builtins.toJSON result.messages}, evaluates: ${lib.boolToString result.builds})"
    );

  accepted =
    let
      result = failedAssertions {
        auth = {
          mode = "cloudflare-access";
          teamDomain = "example.cloudflareaccess.com";
          audiences = [ "app-aud" ];
        };
        preview = {
          url = "https://preview.example.com";
          accessAudiences = [ "preview-aud" ];
        };
        github = {
          trustedBots = [
            "my-reviewer[bot]"
            "ci-helper[bot]"
          ];
        };
      };
    in
    pkgs.runCommand "claude-remote-manager-eval-accepted" { } (
      if result.messages != [ ] then
        throw "a valid configuration was refused: ${builtins.toJSON result.messages}"
      else if !(lib.hasSuffix "/bin/gh" (result.environment.GH_EXECUTABLE or "")) then
        throw "GH_EXECUTABLE is not the gh of github.package: ${
          builtins.toJSON (result.environment.GH_EXECUTABLE or null)
        }"
      else if result.environment ? GITHUB then
        throw "GITHUB is set although github.enable is on"
      else if result.environment.PR_TRUSTED_BOTS or null != "my-reviewer[bot],ci-helper[bot]" then
        throw "github.trustedBots did not reach PR_TRUSTED_BOTS: ${
          builtins.toJSON (result.environment.PR_TRUSTED_BOTS or null)
        }"
      else
        "touch $out"
    );
in
{
  package = self.packages.${system}.default;

  vm-install = vmTest { name = "install"; };

  eval-valid-configuration = accepted;

  eval-cloudflare-access-without-audience = expectFailure "cloudflare-access-without-audience" {
    auth = {
      mode = "cloudflare-access";
      teamDomain = "example.cloudflareaccess.com";
    };
  } "needs auth.teamDomain and auth.audiences";

  eval-preview-without-audience = expectFailure "preview-without-audience" {
    auth = {
      mode = "cloudflare-access";
      teamDomain = "example.cloudflareaccess.com";
      audiences = [ "app-aud" ];
    };
    preview.url = "https://preview.example.com";
  } "needs preview.accessAudiences";

  eval-secret-in-store = expectFailure "secret-in-store" {
    auth.mode = "none";
    vapid.privateKeyFile = "${pkgs.writeText "vapid-key" "not-a-secret"}";
  } "must be absolute paths outside the Nix store";

  eval-missing-user = expectFailure "missing-user" {
    auth.mode = "none";
    user = "nobody-defined";
  } "needs users.users.nobody-defined defined";

  eval-github-off =
    let
      result = failedAssertions {
        auth.mode = "none";
        github.enable = false;
      };
    in
    pkgs.runCommand "claude-remote-manager-eval-github-off" { } (
      if result.environment.GITHUB or null == "off" && !(result.environment ? GH_EXECUTABLE) then
        "touch $out"
      else
        throw "github.enable = false did not set GITHUB=off: ${builtins.toJSON result.environment}"
    );

  eval-desktop =
    let
      result = failedAssertions {
        auth.mode = "none";
        desktop = {
          enable = true;
          chrome.package = pkgs.writeShellScriptBin "google-chrome-stable" "";
        };
      };
      off = failedAssertions { auth.mode = "none"; };
      # Without Chrome the unfree default package is never evaluated.
      noChrome = failedAssertions {
        auth.mode = "none";
        desktop = {
          enable = true;
          chrome.enable = false;
        };
      };
      env = result.environment;
    in
    pkgs.runCommand "claude-remote-manager-eval-desktop" { } (
      if
        env.DESKTOP_DISPLAY or null == ":10"
        && env.DESKTOP_CHROME or null == "on"
        && lib.hasSuffix "/bin/google-chrome-stable" (env.CHROME_EXECUTABLE or "")
        && lib.hasSuffix "/bin/x11vnc" (env.X11VNC_EXECUTABLE or "")
        && !(off.environment ? DESKTOP_DISPLAY)
        && noChrome.environment.DESKTOP_CHROME or null == "off"
        && !(noChrome.environment ? CHROME_EXECUTABLE)
      then
        "touch $out"
      else
        throw "desktop.enable did not set the desktop environment: ${builtins.toJSON env}"
    );

  eval-root = expectFailure "root" {
    auth.mode = "none";
    user = "root";
  } "must not run as root";
}
