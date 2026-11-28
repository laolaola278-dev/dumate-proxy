import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export function tempDir(prefix = "dumate-proxy-test-") {
  return mkdtempSync(join(tmpdir(), prefix))
}

export function cleanup(dir) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // Windows 上可能被占用，忽略
  }
}

export const results = { pass: 0, fail: 0 }

export async function check(name, fn) {
  try {
    const value = await fn()
    if (value === false) throw new Error("返回 false")
    results.pass++
    console.log("  PASS " + name)
  } catch (err) {
    results.fail++
    console.log("  FAIL " + name + " :: " + (err?.message ?? err))
  }
}

export function assert(condition, message) {
  if (!condition) throw new Error(message || "断言失败")
}

export function assertEqual(actual, expected, message) {
  if (actual !== expected) throw new Error((message ? message + ": " : "") + "期望 " + JSON.stringify(expected) + "，实际 " + JSON.stringify(actual))
}

export function assertThrows(fn, message) {
  try {
    fn()
  } catch {
    return
  }
  throw new Error(message || "应该抛错但没有")
}

export function done() {
  console.log("  ── " + results.pass + " pass, " + results.fail + " fail")
  process.exitCode = results.fail ? 1 : 0
}
