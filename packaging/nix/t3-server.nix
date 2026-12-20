# The T3 Code server (`t3`) from the fork's published release, for NixOS hosts.
# It unpacks the release AppImage's app.asar and runs the server on the bundled
# Electron in Node mode, so nothing is rebuilt here. It has no web UI or
# desktop app; clients connect over the network. Run ./update-release.sh <tag>
# to point it at a newer release.
{
  lib,
  fetchurl,
  appimageTools,
  buildFHSEnv,
}:
let
  tag = "v0.1.16-burak.11";
  asset = "T3-Code-x86_64.AppImage";
  hash = "sha256-YEqZZ2titGN21peqdCme/0G1MtOp+2O3gwlEhRT3tjY=";

  pname = "t3";
  version = lib.removePrefix "v" tag;
  src = fetchurl {
    url = "https://github.com/BUR4KBEY/t3code/releases/download/${tag}/${asset}";
    inherit hash;
  };
  extracted = appimageTools.extract { inherit pname version src; };
in
# wrapAppImage forces the desktop AppRun. Keep its libraries, but launch the CLI instead.
buildFHSEnv {
  inherit pname version;
  inherit (appimageTools.defaultFhsEnvArgs) targetPkgs multiPkgs;
  # The AppImage's native modules are built for Electron, so Node alone can't load them.
  runScript = "env ELECTRON_RUN_AS_NODE=1 ${extracted}/t3code ${extracted}/resources/app.asar/apps/server/dist/bin.mjs";
  meta = {
    description = "T3 Code server, from the BUR4KBEY fork release";
    homepage = "https://github.com/BUR4KBEY/t3code";
    license = lib.licenses.mit;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    mainProgram = "t3";
    platforms = [ "x86_64-linux" ];
  };
}
