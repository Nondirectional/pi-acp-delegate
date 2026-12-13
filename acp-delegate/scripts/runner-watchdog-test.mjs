/**
 * runner-watchdog-test.mjs — 不调主模型，直接驱动 Runner 验证"没救了"的两道看门狗
 *
 * 做什么：用 pi 自带的 jiti 加载本扩展的 Runner（与 pi 加载扩展同一条路径），起真实的
 * `pi --mode json -p` 子进程，让它在两种情形下收场，断言 run 的终态与错误摘录：
 *
 *   A. 终局失败（provider 返回 403，非 retryable）：pi 自己放弃 → exit 0。
 *      修以前：finalText 为空 → NO_FINAL_OUTPUT（摘录里看不到 403）；若流式吐了半截 → 误判 completed。
 *      修以后：failed，errors 里有 "403"，不被判 completed。这一场景**不需要任何看门狗动手**
 *      （阈值设为 0 关闭），验证的是终态判定本身。
 *
 *   B. 连续错误提前失败（ERROR_STREAK=2 + 连接被拒，retryable）：pi 会一直重试（本机
 *      maxRetries=10，退避合计 362s）。修以前只能等硬时限；修以后第 2 条 error 就被看门狗杀。
 *
 * 用法：node scripts/runner-watchdog-test.mjs [A] [B]
 * 需要：能执行 pi。B 用 127.0.0.1:9 模拟连接被拒，不碰网络；A 需要能访问 api.groq.com（回 403）。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const EXT = resolve(HERE, "..");

// 与 selftest.sh 同款：从 PATH 里的 pi 反推安装目录，拿它自带的 jiti
const PI_BIN = spawnSync("bash", ["-lc", 'readlink -f "$(command -v pi)"'], { encoding: "utf-8" }).stdout.trim();
if (!PI_BIN || !existsSync(PI_BIN)) {
  console.error("找不到 pi 命令，请确认它在 PATH 里");
  process.exit(2);
}
let PI_PKG = "";
for (let d = PI_BIN; d !== "/" && d; d = dirname(d)) {
  if (basename(d) === "pi-coding-agent" && existsSync(join(d, "node_modules", "@earendil-works", "pi-tui", "package.json"))) {
    PI_PKG = d;
    break;
  }
}
const JITI = join(PI_PKG, "node_modules", "jiti", "lib", "jiti.mjs");
if (!PI_PKG || !existsSync(JITI)) {
  console.error(`从 ${PI_BIN} 反推不到 pi 安装目录或它自带的 jiti`);
  process.exit(2);
}

// 镜像源码到 /tmp，旁边放 pi 依赖软链（扩展目录下不能放 node_modules）
const WORK = join(tmpdir(), "acpdlg-runner-watchdog");
rmSync(WORK, { recursive: true, force: true });
mkdirSync(join(WORK, "node_modules", "@earendil-works"), { recursive: true });
for (const f of ["runner.ts", "events.ts", "config.ts", "agents.ts"]) {
  // runner.ts 运行时依赖 agents.ts（packageDir）；agents.ts 的 pi 导入都是 type-only
  writeFileSync(join(WORK, f), readFileSync(join(EXT, f), "utf-8"));
}
for (const p of ["pi-ai", "pi-tui", "pi-agent-core", "pi-schema"]) {
  symlinkSync(join(PI_PKG, "node_modules", "@earendil-works", p), join(WORK, "node_modules", "@earendil-works", p), "dir");
}
// agents.ts 运行时要用 pi-coding-agent 的 getAgentDir/parseFrontmatter；jiti 以 WORK 为根解析，
// 所以 pi-coding-agent 的软链必须是"目录软链"（与 selftest.sh 同款，它内部指向 cli.js 的 ESM 入口）
symlinkSync(PI_PKG, join(WORK, "node_modules", "@earendil-works", "pi-coding-agent"), "dir");
mkdirSync(join(WORK, "agents"), { recursive: true });
const cwd = join(WORK, "cwd");
mkdirSync(cwd, { recursive: true });

const { createJiti } = await import(JITI);
const jiti = createJiti(join(WORK, "runner.ts"), { interopDefault: true, tryNative: false });
const { Runner } = await jiti.import("./runner.ts");
const { resolvePolicy } = await jiti.import("./config.ts");

let failed = 0;
function check(label, ok) {
  if (ok) console.log("  ✓", label);
  else {
    failed++;
    console.log("  ✗", label);
  }
}

/** 起一个子代理并等到终态；env 只注入到子进程（Runner 用 process.env 派生子进程 env），用完还原。 */
async function launch({ model, env, policy, task = "reply with exactly: OK" }) {
  const saved = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    const runner = new Runner(resolvePolicy(policy));
    const t0 = Date.now();
    const run = runner.create(
      { agentName: "oracle", systemPrompt: "你是测试用的子代理。", tools: [], modelArg: model, cwd, depth: 1, childSync: true, sync: true, maxDepth: 2 },
      { task, timeoutMs: 120_000 },
    );
    await runner.wait(run, 150_000);
    return { run, elapsed: Date.now() - t0, activity: readFileSync(run.activityFile, "utf-8") };
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
function report(res) {
  const { run, elapsed, activity } = res;
  console.log(`  耗时 ${elapsed}ms · status=${run.status} · exit=${run.exitCode} · timedOut=${run.timedOut ?? "-"}`);
  console.log(`  errors: ${JSON.stringify(run.state.errors).slice(0, 260)}`);
  console.log("  活动日志尾部:\n" + activity.trim().split("\n").slice(-9).map((l) => "    " + l.slice(0, 170)).join("\n"));
}

const which = process.argv.slice(2).filter((a) => /^[AB]$/.test(a));
const list = which.length ? which : ["A", "B"];

if (list.includes("A")) {
  console.log("\n=== A: 终局失败（403，非 retryable）→ failed、摘录含 403、不误判 completed；看门狗关闭 ===");
  const r = await launch({
    model: "groq/llama-3.1-8b-instant",
    env: { GROQ_API_KEY: "{{SECRET_rzjcbgev}}" },
    policy: { PI_ACP_DELEGATE_ERROR_STREAK: "0" },
  });
  report(r);
  const errs = r.run.state.errors.join("\n");
  check("status=failed", r.run.status === "failed");
  check("lastStopReason=error", r.run.state.lastStopReason === "error");
  check("terminalError 已置（willRetry=false）", !!r.run.state.terminalError);
  check("摘录含 403/401", /40[13]/.test(errs));
  check("exit 0 且不是被杀的（pi 自己退）", r.run.exitCode === 0 && !r.run.timedOut);
  check("活动日志有 !! 错误行", /!! 40[13]/.test(r.activity));
  check("活动日志有「终局失败」", r.activity.includes("终局失败"));
  check("阈值 0 = 关闭（快照）", r.run.errorStreakLimit === 0);
  check("耗时 < 60s", r.elapsed < 60_000);
}

if (list.includes("B")) {
  console.log("\n=== B: 连续错误（连接被拒，retryable）→ 第 2 条 error 即被看门狗杀，不等 pi 的退避重试 ===");
  const r = await launch({
    model: "openai/gpt-4o-mini",
    env: { OPENAI_API_KEY: "sk-probe", OPENAI_BASE_URL: "http://127.0.0.1:9/v1" },
    policy: { PI_ACP_DELEGATE_ERROR_STREAK: "2" },
  });
  report(r);
  check("status=failed", r.run.status === "failed");
  check("timedOut 含 'error streak 2'", /error streak 2/.test(r.run.timedOut ?? ""));
  check("errorStreak >= 2", r.run.state.errorStreak >= 2);
  check("firstSuccessAt=0（从未成功）", r.run.state.firstSuccessAt === 0);
  check("willRetry 曾为 true（pi 本来还会继续重试）", r.activity.includes("(will retry)"));
  check("阈值快照=2", r.run.errorStreakLimit === 2);
  check("没有 terminalError（pi 还没放弃，是我们先动手的）", r.run.state.terminalError === undefined);
  check("耗时 < 30s（没等 362s 退避）", r.elapsed < 30_000);
}

console.log(failed === 0 ? "\n全部通过" : `\n${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
