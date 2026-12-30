// Finds and runs a help compiler: Microsoft's hhc.exe, or Free Pascal's chmcmd.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

/** `{kind, command, separator}`, or throws when neither compiler is there. */
export function findCompiler() {
  const programs = process.env['ProgramFiles(x86)'] ?? process.env.ProgramFiles
  const hhc = [
    process.env.HHC,
    programs && path.join(programs, 'HTML Help Workshop', 'hhc.exe'),
  ].find((f) => f && fs.existsSync(f))
  if (process.env.HHC && hhc !== process.env.HHC)
    throw new Error(`HHC points to ${process.env.HHC}, which does not exist`)
  if (hhc) return { kind: 'hhc', command: hhc, separator: '\\' }

  const chmcmd = process.env.CHMCMD ?? 'chmcmd'
  if (!spawnSync(chmcmd, ['-h']).error)
    return { kind: 'chmcmd', command: chmcmd, separator: '/' }
  throw new Error(
    'No help compiler. Install Microsoft HTML Help Workshop (or set HHC to hhc.exe), ' +
      'or Free Pascal\'s chmcmd (Debian/Ubuntu: apt install fp-utils).'
  )
}

/**
 * chmcmd (3.2.2) names the last listing chunk of the directory as the first
 * one, so whoever lists the files, chmlib for one, finds only the tail. The
 * chunks themselves are linked correctly: the first has no predecessor.
 */
function repairDirectory(file) {
  const b = fs.readFileSync(file)
  const directory = Number(b.readBigUInt64LE(0x48))
  const chunkSize = b.readUInt32LE(directory + 0x10)
  const chunkCount = b.readUInt32LE(directory + 0x2c)
  for (let i = 0; i < chunkCount; i++) {
    const at = directory + b.readUInt32LE(directory + 0x08) + i * chunkSize
    if (b.toString('latin1', at, at + 4) !== 'PMGL') continue
    if (b.readInt32LE(at + 0x0c) !== -1) continue
    b.writeUInt32LE(i, directory + 0x20)
    fs.writeFileSync(file, b)
    return
  }
  throw new Error(`${file} has no first directory chunk`)
}

/** Compile `<name>.hhp` in `dir`; returns the path of the .chm. */
export function compile(compiler, dir, name) {
  const output = path.join(dir, `${name}.chm`)
  fs.rmSync(output, { force: true })
  const args =
    compiler.kind === 'hhc' ? [`${name}.hhp`] : ['--no-html-scan', `${name}.hhp`]
  const run = spawnSync(compiler.command, args, { cwd: dir, encoding: 'utf8' })
  if (run.error) throw run.error
  const log = `${run.stdout}${run.stderr}`
  fs.writeFileSync(path.join(dir, `${compiler.kind}.log`), log)
  // hhc.exe exits with 1 when it succeeded and 0 when it did not.
  const good = compiler.kind === 'hhc' ? run.status === 1 : run.status === 0
  const complaints = log
    .split(/\r?\n/)
    .filter((l) => /HHC\d+: (Error|Warning)/i.test(l) || /^\s*(error|fatal)\b/i.test(l))
  if (!good || complaints.length || !fs.existsSync(output))
    throw new Error(
      `${compiler.command} failed (exit code ${run.status})\n${complaints.join('\n') || log}`
    )
  if (compiler.kind === 'chmcmd') repairDirectory(output)
  return output
}
