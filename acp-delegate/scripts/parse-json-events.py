#!/usr/bin/env python3
"""解析 pi --mode json 的输出，打印系统提示里的工具清单、ACP 痕迹检查、工具结果与回复。
用法：pi --mode json ... | python3 parse-json-events.py"""
import json
import re
import sys

ACP_TOOLS = ("compress", "decompress", "search_context", "acp_status")


def main() -> int:
    tool_names = []
    acp_in_system = False
    delegate_note = False
    bili_traces = []
    tool_results = []
    assistant = []
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            e = json.loads(line)
        except Exception:
            continue
        if e.get("type") != "message_end":
            continue
        m = e["message"]
        role = m.get("role")
        if role == "system":
            s = m.get("sections", {}) or {}
            full = " ".join(str(v) for v in s.values())
            tools = s.get("tools", "")
            tool_names = re.findall(r"^- ([a-zA-Z_]+):", tools, re.M)
            acp_in_system = any(t in tool_names for t in ACP_TOOLS)
            delegate_note = "ACP_DELEGATE NOTIFICATIONS" in full
            low = full.lower()
            for k in ("billion-context", "/acp-cache", "acp_status", "bili"):
                if k in low:
                    bili_traces.append(k)
        elif role == "toolResult":
            t = "".join(c.get("text", "") for c in m.get("content", []) if c.get("type") == "text")
            tool_results.append(t)
        elif role == "assistant":
            t = "".join(c.get("text", "") for c in m.get("content", []) if c.get("type") == "text")
            if t.strip():
                assistant.append(t)

    print("系统提示工具列表:", tool_names)
    print("含 ACP 压缩工具(compress/decompress/search_context/acp_status)?", acp_in_system)
    print("含 ACP_DELEGATE NOTIFICATIONS 说明段?", delegate_note)
    print("bili 痕迹:", bili_traces or "无")
    for t in tool_results:
        print("TOOLRESULT:", t[:320].replace("\n", " | "))
    for t in assistant:
        print("ASSISTANT:", t[:240].replace("\n", " | "))
    return 0


if __name__ == "__main__":
    sys.exit(main())
