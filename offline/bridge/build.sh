#!/bin/bash
# Builds ssh-bridge for Linux from 2.4 on and for macOS from 10.5 on, both on i386, into dist/. For
# Windows, see build.ps1, and for everything else, the beginning of bridge.c.
#
#   build.sh [<folder for the compiler>]
#
# One compiler makes both: Zig, which comes as a package for Python.
set -euo pipefail
cd "$(dirname "$0")"
tools=${1:-.zig}
if [ ! -x "$tools/bin/python" ]; then
  python3 -m venv "$tools"
  "$tools/bin/pip" install -q --disable-pip-version-check ziglang==0.17.1
fi
zig() { "$tools/bin/python" -m ziglang cc -std=gnu99 -DBARE -mcpu=i386 -Os -s -Wall -Wextra -Werror -fno-stack-protector -fno-builtin -nostdlib -static -ffreestanding -fno-pic "$@" bridge.c; }
mkdir -p dist
zig -target x86-linux-none -o dist/ssh-bridge-linux
# Nothing in there is of the system it is made for.
zig -target x86-freestanding-none -Wl,--image-base=0x2000 -Wl,-z,max-page-size=4096 -o dist/macos.elf
python3 macho.py dist/macos.elf dist/ssh-bridge-macos
rm dist/macos.elf
chmod +x dist/ssh-bridge-*
ls -l dist
