#!/usr/bin/env node
import readline from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const state = {
  speedMs: 0, // 真实流式时不需要逐字符延迟（可保留做“打字机效果”）
  isStreaming: false,
  abortController: null,
};

const API_URL = "http://127.0.0.1:8000/debug/stream";

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  prompt: '\n💬 请输入你的问题（输入 "/help" 查看命令）:\n> ',
});

console.log("🚀 欢迎使用 CLI 问答助手（本地服务流式模式）！");
rl.prompt();

/**
 * Ctrl+C 行为：
 * - 若正在流式输出：中断本次请求，不退出
 * - 否则：退出
 */
process.on("SIGINT", () => {
  if (state.isStreaming && state.abortController) {
    state.abortController.abort();
    return;
  }
  console.log("\n👋 再见！");
  rl.close();
});

rl.on("line", async (input) => {
  const text = input.trim();
  if (!text) return rl.prompt();

  if (text.startsWith("/")) {
    handleCommand(text);
    return rl.prompt();
  }

  await streamAnswerFromLocalService(text);
  rl.prompt();
});

rl.on("close", () => process.exit(0));

function handleCommand(raw) {
  const cmd = raw.slice(1).trim().toLowerCase();

  switch (cmd) {
    case "help":
      console.log("可用命令：");
      console.log(`  /help                    显示帮助`);
      console.log(`  /exit                    退出`);
      console.log(`  /clear                   清屏`);
      break;

    case "exit":
      console.log("👋 再见！");
      rl.close();
      break;

    case "clear":
      process.stdout.write("\x1bc");
      console.log("🚀 欢迎使用 CLI 问答助手（本地服务流式模式）！");
      break;

    default:
      console.log(`⚠️ 未知命令：/${cmd}（输入 /help 查看命令）`);
  }
}

/**
 * 单行动态 loading（spinner）
 * - 使用 \r 回到行首覆盖输出
 * - stop() 时清空该行
 */
function startLoading(text = "🤖 正在请求") {
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let i = 0;

  // 先换行，确保 spinner 在独立行里
  process.stdout.write("\n");

  const timer = setInterval(() => {
    const frame = frames[i++ % frames.length];
    process.stdout.write(`\r${frame} ${text}...`);
  }, 80);

  const stop = () => {
    clearInterval(timer);
    process.stdout.write("\r\x1b[2K"); // 清掉当前行
  };

  return stop;
}

/**
 * 从本地服务获取流式回答（SSE）
 * POST http://127.0.0.1:8000/debug/stream
 * body: { question: "xxx" }
 */
async function streamAnswerFromLocalService(question) {
  const ac = new AbortController();
  state.abortController = ac;
  state.isStreaming = true;

  // ✅ loading：直到收到首个 chunk 才停止
  const stopLoading = startLoading("🤖 正在请求本地服务");

  try {
    const res = await fetch(API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
      },
      body: JSON.stringify({ question }),
      signal: ac.signal,
    });

    if (!res.ok) {
      stopLoading();
      const txt = await safeReadText(res);
      process.stdout.write(
        `⚠️ 请求失败：${res.status} ${res.statusText}\n${txt ? txt + "\n" : ""}\n`
      );
      return;
    }

    if (!res.body) {
      stopLoading();
      process.stdout.write("⚠️ 响应没有 body（无法流式读取）\n\n");
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    let startedAnswer = false; // ✅ 是否已开始输出回答（收到首 chunk）

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      // ✅ 一旦读到第一段数据：停止 loading，并开始输出回答
      if (!startedAnswer) {
        startedAnswer = true;
        stopLoading();
        process.stdout.write("🤖 回答：");
      }

      buffer += decoder.decode(value, { stream: true });

      // SSE 事件用空行分隔（\n\n）
      let idx;
      while ((idx = buffer.indexOf("\n\n")) !== -1) {
        const rawEvent = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);

        const evt = parseSSE(rawEvent);
        if (!evt) continue;

        // 约定：event: delta/done/error
        if (evt.event === "delta") {
          const delta = evt.data?.delta ?? evt.data ?? "";
          if (typeof delta === "string") {
            process.stdout.write(delta);
            if (state.speedMs > 0) {
              await delay(state.speedMs, undefined, { signal: ac.signal });
            }
          }
        } else if (evt.event === "error") {
          process.stdout.write(
            `\n⚠️ 服务端错误：${evt.data?.error ?? JSON.stringify(evt.data)}\n\n`
          );
          return;
        } else if (evt.event === "done") {
          process.stdout.write("\n\n");
          return;
        } else {
          // 其他事件：可按需打印
          // process.stdout.write(`\n[${evt.event}] ${JSON.stringify(evt.data)}\n`);
        }
      }
    }

    // 如果服务结束了但从未收到 chunk
    if (!startedAnswer) {
      stopLoading();
      process.stdout.write("🤖 回答：（无返回内容）\n\n");
      return;
    }

    process.stdout.write("\n\n");
  } catch (e) {
    stopLoading();
    if (ac.signal.aborted) {
      process.stdout.write("⚠️ 已中断本次请求\n\n");
      return;
    }
    // 打印更可诊断的信息
    // console.log("❌ fetch error:", e);
    // console.log("❌ cause:", e?.cause);
    process.stdout.write(`⚠️ 请求异常：${e?.message ?? String(e)}\n\n`);
  } finally {
    state.isStreaming = false;
    state.abortController = null;
  }
}

/**
 * 解析单个 SSE event block
 * 支持：
 * event: xxx
 * data: {...} 或 data: "..."
 */
function parseSSE(block) {
  const lines = block.split(/\r?\n/);

  let event = "message";
  const dataLines = [];

  for (const line of lines) {
    if (line.startsWith("event:")) {
      event = line.slice("event:".length).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice("data:".length).trim());
    }
  }

  if (!dataLines.length) return null;

  const dataText = dataLines.join("\n");
  let data = dataText;
  try {
    data = JSON.parse(dataText);
  } catch {
    // 保留原文本
  }

  return { event, data };
}

async function safeReadText(res) {
  try {
    return await res.text();
  } catch {
    return "";
  }
}
