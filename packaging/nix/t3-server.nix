# The T3 Code server (`t3`) from the fork's published release, for NixOS hosts.
# It unpacks the release AppImage's app.asar and runs the server on the bundled
# Electron in Node mode, so nothing is rebuilt here. It has no web UI or
# desktop app; clients connect over the network. Run ./update-release.sh <tag>
# to point it at a newer release.
{
  lib,
  fetchurl,
  appimageTools,
  writeShellScript,
}:
let
  tag = "v0.1.16-burak.1";
  asset = "T3-Code-x86_64.AppImage";
  hash = "sha256-k5Xk5i808gkfZB7V267c1Juxmgjn3aAGRWnWJS0Zxcw=";

  pname = "t3";
  version = lib.removePrefix "v" tag;
  src = fetchurl {
    url = "https://github.com/BUR4KBEY/t3code/releases/download/${tag}/${asset}";
    inherit hash;
  };
  extracted = appimageTools.extract { inherit pname version src; };
in
appimageTools.wrapAppImage {
  inherit pname version;
  src = extracted;
  # The AppImage's native modules are built for Electron, so Node alone can't load them.
  runScript = writeShellScript "t3" ''
    export ELECTRON_RUN_AS_NODE=1
    exec ${extracted}/t3code ${extracted}/resources/app.asar/apps/server/dist/bin.mjs "$@"
  '';
  meta = {
    description = "T3 Code server, from the BUR4KBEY fork release";
    homepage = "https://github.com/BUR4KBEY/t3code";
    license = lib.licenses.mit;
    mainProgram = "t3";
    platforms = [ "x86_64-linux" ];
  };
}
