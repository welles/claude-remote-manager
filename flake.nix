{
  description = "Claude Remote Manager: development shell";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";

  # Only a dev shell: the app runs as the container image (Dockerfile).
  outputs =
    { nixpkgs, ... }:
    let
      systems = [ "x86_64-linux" ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
      pkgsFor = system: import nixpkgs { inherit system; };
    in
    {
      devShells = forAllSystems (system: {
        default = (pkgsFor system).mkShell {
          packages = with (pkgsFor system); [
            nodejs_24
            jq
          ];
        };
      });

      formatter = forAllSystems (system: (pkgsFor system).nixfmt-rfc-style);
    };
}
