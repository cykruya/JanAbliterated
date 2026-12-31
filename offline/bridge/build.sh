#!/bin/bash
# Builds ssh-bridge for everything but Windows (see build.ps1) into dist/.
#
#   build.sh [<folder for the compiler>]
#
# One compiler makes all of them: Zig, which comes as a package for Python.
set -euo pipefail
cd "$(dirname "$0")"
tools=${1:-.zig}
if [ ! -x "$tools/bin/python" ]; then
  python3 -m venv "$tools"
  "$tools/bin/pip" install -q --disable-pip-version-check ziglang==0.17.1
fi
zig() { "$tools/bin/python" -m ziglang cc -Os -s -Wall -Wextra -Werror -fno-stack-protector "$@" bridge.c; }
mkdir -p dist
# The name is that of the system and the processor, as `uname -s -m` has them.
linux() { zig -nostdlib -static -ffreestanding -fno-pic -target "$2" -o "dist/ssh-bridge-linux-$1" "${@:3}" & }
linux i386 x86-linux-none -mcpu=i386
linux x86_64 x86_64-linux-none
linux arm arm-linux-none -mcpu=arm926ej_s -marm -mfloat-abi=soft
linux aarch64 aarch64-linux-none
linux mips mips-linux-none -mcpu=mips32 -msoft-float -mno-abicalls -G0 -Wl,-e,__start
linux mipsel mipsel-linux-none -mcpu=mips32 -msoft-float -mno-abicalls -G0 -Wl,-e,__start
linux riscv64 riscv64-linux-none
for processor in x86_64 aarch64; do zig -target $processor-macos -o dist/ssh-bridge-darwin-$processor & done
wait
ls -l dist
