"""Makes a program for macOS on i386 of one for i386 that needs no system: the machine code is the
same, and only what tells the system where it goes is not. No compiler of today does that.

    macho.py <ELF file> <Mach-O file>
"""
import struct
import sys

PAGE = 4096


def up(number):
    return (number + PAGE - 1) & -PAGE


def main(source, target):
    elf = open(source, "rb").read()
    assert elf[:6] == b"\x7fELF\x01\x01", "an ELF file of 32 bits"
    entry, headers = struct.unpack_from("<II", elf, 24)
    size, count = struct.unpack_from("<HH", elf, 42)
    # The header, in a page of its own, below which nothing is.
    segments = [("__PAGEZERO", 0, PAGE, b"", 0), ("__TEXT", PAGE, PAGE, None, 5)]
    for n in range(count):
        kind, offset, address, _, inside, whole, rights, _ = struct.unpack_from("<8I", elf, headers + n * size)
        if kind != 1 or not whole:
            continue
        before = address % PAGE
        begin = address - before
        assert begin >= segments[-1][1] + segments[-1][2], "one after the other"
        data = bytes(before) + elf[offset : offset + inside]
        # ELF has 1 for running and 4 for reading, and it is the other way round here.
        mach = (rights & 2) | (rights & 4) >> 2 | (rights & 1) << 2
        segments.append((f"__LOAD{n}", begin, up(before + whole), data.ljust(up(len(data)), b"\0"), mach))
    commands = b""
    files = b""
    for name, address, whole, data, rights in segments:
        at = 0 if data is None or not data else PAGE + len(files)
        length = PAGE if data is None else len(data)
        commands += struct.pack("<II16s8I", 1, 56, name.encode(), address, whole, at, length, rights, rights, 0, 0)
        files += data or b""
    registers = [0] * 16
    registers[10] = entry
    commands += struct.pack("<4I16I", 5, 80, 1, 16, *registers)
    header = struct.pack("<7I", 0xFEEDFACE, 7, 3, 2, len(segments) + 1, len(commands), 1) + commands
    assert len(header) <= PAGE
    with open(target, "wb") as file:
        file.write(header.ljust(PAGE, b"\0") + files)


main(*sys.argv[1:])
