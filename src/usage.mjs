// 积分与签到。两个接口都是 GET 即可，签到是 POST（需要 csrftoken + 域过滤 Cookie）。
//
// 签到 Outcome 的语义按宿主习惯保留：
//   done      = 今天已经签过
//   claimed   = 本次签到成功且积分已到账
//   inactive  = 请求进了但积分还没到账（不宣称成功）
//   failed    = 什么也没拿到，值得重试；带 signIn=expired 表示要重新登录

export const QUOTA_PATH =
  "/api/dumate/points/quota_overview?timezone=Asia%2FShanghai&clientType=desktop&ignoreLoginBonus=true"
export const BONUS_INFO_PATH = "/api/dumate/points/loginBonusInfo"
export const BONUS_CLAIM_PATH = "/api/dumate/points/loginBonus"
export const USER_INFO_PATH = "/api/dumate/user/info"
export const TOKEN_PATH = "/api/dumate/app/token/get"

export async function fetchUserInfo(consoleApi, cookieHeader) {
  const result = await consoleApi.get(USER_INFO_PATH, cookieHeader)
  return {
    accountId: String(result?.bceAccountId ?? result?.bceUserId ?? ""),
    name: String(result?.displayName ?? ""),
  }
}

export async function fetchBonusInfo(consoleApi, cookieHeader) {
  try {
    return await consoleApi.get(BONUS_INFO_PATH, cookieHeader)
  } catch (err) {
    if (err?.signIn === "expired") throw err
    return null
  }
}

function normalizePack(pack) {
  const expireRaw = pack?.expireDate
  const expireMs = expireRaw == null ? NaN : Number(expireRaw) * 1000
  return {
    status: String(pack?.status ?? ""),
    totalPoints: Number(pack?.totalPoints ?? 0) || 0,
    expireAt: Number.isFinite(expireMs) && expireMs > 0 ? new Date(expireMs).toISOString() : null,
    expireMs: Number.isFinite(expireMs) && expireMs > 0 ? expireMs : null,
  }
}

export async function fetchQuota(consoleApi, cookieHeader) {
  // quota_overview 失败必须抛出去：登录失效不能被吞成“额度接口不可用”。
  const overview = await consoleApi.get(QUOTA_PATH, cookieHeader)
  const bonus = await fetchBonusInfo(consoleApi, cookieHeader)

  const total = Number.parseFloat(overview?.totalPoints ?? "0") || 0
  const used = Number.parseFloat(overview?.usedPoints ?? "0") || 0
  const packs = [...(overview?.subscription ?? []), ...(overview?.incremental ?? [])].map(normalizePack)
  let soonest = null
  for (const pack of packs) {
    if (pack.status !== "active" || !pack.expireMs) continue
    if (!soonest || pack.expireMs < soonest.expireMs) soonest = { expireMs: pack.expireMs, points: pack.totalPoints }
  }

  return {
    total,
    used,
    remaining: Math.max(0, total - used),
    percentUsed: total > 0 ? (100 * used) / total : 0,
    packs,
    soonest: soonest ? { expireAt: new Date(soonest.expireMs).toISOString(), points: soonest.points } : null,
    bonus: bonus
      ? { hasIssuedToday: bonus.hasIssued === true, days: Number(bonus.totalTimes ?? 0) || 0, totalPoints: Number(bonus.totalPoints ?? 0) || 0 }
      : null,
  }
}

export async function runCheckin(consoleApi, { cookieHeader, csrf, budgetMs = 25000, now = Date.now } = {}) {
  const deadline = now() + budgetMs
  try {
    const before = await consoleApi.get(BONUS_INFO_PATH, cookieHeader)
    if (before?.hasIssued === true) {
      return { outcome: "done", message: "今日已签到（累计 " + (before.totalTimes ?? "?") + " 天）" }
    }
    if (now() >= deadline) return { outcome: "failed", message: "签到超时，稍后重试" }

    const beforePoints = Number.parseFloat(before?.totalPoints ?? "0") || 0
    await consoleApi.post(BONUS_CLAIM_PATH, {}, { cookieHeader, csrf })

    let after = null
    try {
      after = await consoleApi.get(BONUS_INFO_PATH, cookieHeader)
    } catch {
      // 读不到就按“未到账”处理
    }
    if (after?.hasIssued === true) {
      // 积分从实际差额算，不硬编码 500（这个数额历史上变过）。
      const delta = Math.max(0, Math.round((Number.parseFloat(after.totalPoints ?? "0") || 0) - beforePoints))
      return {
        outcome: "claimed",
        ...(delta ? { credit: delta } : {}),
        message: "签到成功" + (delta ? " +" + delta + " 积分" : "") + "（累计 " + (after.totalTimes ?? "?") + " 天）",
      }
    }
    return { outcome: "inactive", message: "签到请求已提交，但今日积分尚未到账（可能延迟，稍后重试）" }
  } catch (err) {
    return {
      outcome: "failed",
      message: err?.message ?? String(err),
      ...(err?.signIn === "expired" ? { signIn: "expired" } : {}),
    }
  }
}
