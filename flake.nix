{
  description = "T3 Code server (BUR4KBEY fork)";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { nixpkgs, ... }:
    let
      system = "x86_64-linux";
    in
    {
      packages.${system} = rec {
        t3-server = nixpkgs.legacyPackages.${system}.callPackage ./packaging/nix/t3-server.nix { };
        default = t3-server;
      };
    };
}
