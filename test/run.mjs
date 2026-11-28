#!/usr/bin/env node
// 统一 runner：node test/run.mjs [suite ...]
import { spawnSync } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const only = process.argv.slice(2)
const suites = ["unit", "auth", "server", "security"].filter((s) => !only.length || only.includes(s))
const node = process.execPath
let failed = 0

for (const suite of suites) {
  const started = Date.now()
  const result = spawnSync(node, [join(here, suite + ".mjs")], { encoding: "utf8", timeout: 180_000 })
  const out = (result.stdout ?? "") + (result.stderr ?? "")
  const pass = (out.match(/^  PASS/gm) ?? []).length
  const fail = (out.match(/^  FAIL/gm) ?? []).length
  const ok = result.status === 0 && fail === 0
  if (!ok) failed++
  console.log((ok ? "✓" : "✗") + " " + suite.padEnd(10) + " " + String(pass).padStart(2) + " pass " + fail + " fail " + ((Date.now() - started) / 1000).toFixed(1) + "s")
  if (!ok) {
    console.log(out.split("\n").filter((l) => /FAIL|Error|error/.test(l)).slice(0, 8).map((l) => "    " + l.trim()).join("\n"))
  }
}
console.log("─".repeat(44))
console.log(failed ? "失败套件: " + failed : "全部通过")
process.exitCode = failed ? 1 : 0
