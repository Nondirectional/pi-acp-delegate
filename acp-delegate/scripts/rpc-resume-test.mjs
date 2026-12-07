/**
 * resume-from 测试（确定性版，不依赖父模型多轮配合）
 *
 * 每次 `pi -p` 走一次同步 delegate，runId 从工具结果里精确解析：
 *   阶段 1：同步派 oracle 记住暗号 → 拿 runId₁；确认 <runId₁>.session.jsonl 存在且含暗号
 *   阶段 2：同一进程内（resumeFrom 只认本会话已知的 runId）用 RPC 精确发一条 prompt，
 *           但 delegate 用 async:false 同步——工具结果里直接拿到子代理回复，不等通知。
 *
 * 为什么用 RPC 而不是两次 pi -p：acp_delegate 的 resumeFrom 只接受"本会话已知"的 runId，
 * 新进程不认识上一进程的 run。所以两次派发必须在一个 pi 进程里；用 RPC 是为了能连续发 prompt。
 * 为什么 async:false：同步模式下工具结果就是子代理的回复，不用等通知、不依赖父模型"收到通知后再做什么"。
 *
 * 用法：node scripts/rpc-resume-test.mjs
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const EXT = process.env.ACP_DELEGATE_EXT ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cwd = "/tmp/acpdlg-load/resume";
rmSync(cwd, { recursive: true, force: true });
mkdirSync(cwd, { recursive: true });

const c = spawn(
  "pi",
  ["-ne", "-e", EXT, "--no-skills", "--no-prompt-templates", "--mode", "rpc", "--model", "magpie/group/light-models:low"],
  { cwd, stdio: ["pipe", "pipe", "pipe"] },
);
let err = "";
c.stderr.on("data", (d) => (err += d.toString()));

/** 工具结果分类：派发回执 / 同步结果 / 其它 */
function classify(t) {
  const rid = (t.match(/runId `(del_[a-z0-9_]+)`/) ?? [])[1] ?? null;
  if (/后台运行中/.test(t)) return { kind: "dispatched", rid, t };
  if (/acp_delegate_result|FAILED|CANCELLED/.test(t)) return { kind: "result", rid, t };
  return { kind: "other", rid, t };
}

const got = { first: null, firstResult: null, resume: null, resumeResult: null };
let settled = 0;
const send = (o) => c.stdin.write(JSON.stringify(o) + "\n");

c.stdout.on("data", (d) => {
  for (const raw of d.toString().split("\n")) {
    const l = raw.trim();
    if (!l) continue;
    let e;
    try { e = JSON.parse(l); } catch { continue; }
    if (e.type !== "message_end") continue;
    const m = e.message;
    if (m.role === "toolResult") {
      const t = (m.content ?? []).filter((x) => x.type === "text").map((x) => x.text).join("");
      const r = classify(t);
      if (r.kind === "result") {
        // 第一次同步结果 = 阶段 1（记住暗号）；第二次 = 阶段 2（回忆暗号）
        if (!got.firstResult) {
          got.firstResult = r;
          got.first = r.rid;
        } else if (!got.resumeResult) {
          got.resumeResult = r;
          got.resume = r.rid;
        }
      }
    } else if (m.role === "custom" && m.customType === "acp-delegate-notify") {
      // 同步模式不该有通知（结果已由工具交付）；记一下但不作为流程依据
    }
    if (m.role === "assistant") {
      const txt = (m.content ?? []).filter((x) => x.type === "text").map((x) => x.text).join("");
      if (got.firstResult && !got.resumeResult && settled === 0 && txt.trim()) {
        settled = 1;
        // 阶段 1 的工具结果已拿到，父模型这一轮说完话就发阶段 2
        setTimeout(() => {
          send({
            type: "prompt",
            message:
              `Call acp_delegate exactly once with agent="oracle", async=false, resumeFrom="${got.first}" and task="What was the secret word I told you earlier in this session? Reply with just the word, or REACHED_NO_MEMORY if you have no record of it." ` +
              "The tool returns the result synchronously. Then reply with exactly that result and stop. Do not call any other tool.",
          });
        }, 800);
      }
    }
  }
});

const timer = setTimeout(() => finish("TIMEOUT"), 200_000);
function finish(why) {
  clearTimeout(timer);
  console.log("\n==== 结果 ====");
  if (!got.first || !got.resume) {
    console.log("未能拿到两个 runId:", { first: got.first, resume: got.resume, why });
    console.log("firstResult:", got.firstResult?.t?.slice(0, 200));
    if (err.trim()) console.log("stderr:", err.trim().slice(0, 600));
    c.kill("SIGTERM");
    process.exit(1);
  }
  const oldSession = `/tmp/acp-delegate/${got.first}.session.jsonl`;
  const act = readFileSync(`/tmp/acp-delegate/${got.resume}.activity`, "utf8");
  const resumeFrom = (act.match(/\[resume\] from (\S+)/) ?? [])[1];
  const sessionArg = (act.match(/--session (\S+)/) ?? [])[1];
  const oldHasWord = existsSync(oldSession) && /PINEAPPLE-42/.test(readFileSync(oldSession, "utf8"));
  const answer = got.resumeResult.t;
  console.log("① 旧会话文件存在且含暗号:", oldHasWord, oldSession);
  console.log("② 续跑 argv 的 --session 就是旧文件:", sessionArg === oldSession, sessionArg);
  console.log("③ 子代理答出暗号:", /PINEAPPLE-42/i.test(answer), "→", (answer.match(/<acp_delegate_result[^>]*>([\s\S]*?)<\/acp_delegate_result>/) ?? [, answer.slice(0, 160)])[1].trim().slice(0, 120).replace(/\n/g, " "));
  const ok = oldHasWord && sessionArg === oldSession && /PINEAPPLE-42/i.test(answer);
  console.log(ok ? "PASS" : "FAIL");
  if (err.trim()) console.log("stderr:", err.trim().slice(0, 600));
  c.kill("SIGTERM");
  process.exit(ok ? 0 : 1);
}
const poll = setInterval(() => {
  if (got.resumeResult) { clearInterval(poll); setTimeout(() => finish("done"), 1500); }
}, 500);

send({ type: "open", cwd });
send({ type: "set_model", provider: "magpie", modelId: "group/light-models" });
send({
  type: "prompt",
  message:
    'Call acp_delegate exactly once with agent="oracle", async=false, task="Remember this secret word: PINEAPPLE-42 for later. Reply exactly: STORED". ' +
    "The tool returns the result synchronously. Then reply with exactly that result and stop. Do not call any other tool.",
});
