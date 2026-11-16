{
  description = "Flowless: Node, pnpm and Android build environment (NixOS)";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs = { self, nixpkgs }: let
    system = "x86_64-linux";
    pkgs = import nixpkgs {
      inherit system;
      config.allowUnfree = true;
    };

    # The Android SDK/NDK ship prebuilt binaries that expect an FHS layout,
    # so the shell runs inside an FHS environment. The SDK itself is the one
    # you already have in ~/Android/Sdk (not managed by Nix).
    fhs = pkgs.buildFHSEnv {
      name = "flowless-workspace";
      targetPkgs = p: with p; [
        nodejs_24
        pnpm
        watchman

        jdk17_headless

        gnumake
        gcc
        pkg-config

        zlib
        ncurses
        freetype
        fontconfig
      ];

      profile = ''
        export ANDROID_HOME="$HOME/Android/Sdk"
        export ANDROID_SDK_ROOT="$HOME/Android/Sdk"
        export ANDROID_NDK_ROOT="$ANDROID_HOME/ndk/27.1.12297006"
        export JAVA_HOME="${pkgs.jdk17_headless}/lib/openjdk"
        export _JAVA_OPTIONS="-Djava.awt.headless=true"
        export PS1="(flowless) \\w \\$ "
        export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
      '';

      # --norc: don't read ~/.bashrc, which may `exec` a host shell (e.g. zsh)
      # and put the host's PATH ahead of the FHS one.
      runScript = "bash --norc";
    };
  in {
    packages.${system}.default = fhs;
    apps.${system}.default = {
      type = "app";
      program = "${fhs}/bin/flowless-workspace";
    };
  };
}
