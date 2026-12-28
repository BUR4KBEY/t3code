{
  pkgs,
  config,
  inputs,
  ...
}:
{
  # Node is the exact version package.json's engines.node pins. pnpm_12 runs
  # the packageManager version itself, downloading it into PNPM_HOME.
  packages = [
    inputs.nixpkgs-node.legacyPackages.${pkgs.stdenv.hostPlatform.system}.nodejs_26
    pkgs.pnpm_12
    pkgs.jq
    pkgs.git
    # The desktop build compiles a small browser-secret helper against libsecret.
    pkgs.pkg-config
    pkgs.libsecret
  ];

  # Agents' LSP and debugger. The module's tsc 7 is the language server; the
  # repo's own TypeScript build has no `tsc` on PATH.
  languages.typescript.enable = true;
  env.JS_DEBUG_DAP_SERVER = "${pkgs.vscode-js-debug}/lib/node_modules/js-debug/dist/src/dapDebugServer.js";

  # Keep pnpm's home, store, and cache inside this checkout instead of ~.
  env.PNPM_HOME = "${config.devenv.state}/pnpm";
  env.pnpm_config_store_dir = "${config.devenv.state}/pnpm-store";
  env.pnpm_config_cache_dir = "${config.devenv.state}/pnpm-cache";
  env.npm_config_cache = "${config.devenv.state}/npm-cache";

  env.DEVSHELL_NAME = "t3code";

  enterTest = ''
    test "$(node --version)" = "v$(jq -r .engines.node package.json)"
  '';
}
