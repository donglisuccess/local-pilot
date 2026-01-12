from fastapi import FastAPI
from pydantic import BaseModel
from utils import llm, file_tools
from langchain_core.output_parsers import StrOutputParser
from langchain.prompts import ChatPromptTemplate
import json
from fastapi.responses import StreamingResponse
from typing import  AsyncGenerator, Optional
from langgraph.checkpoint.memory import MemorySaver
from langgraph.prebuilt import create_react_agent
import time
from langchain_core.messages import HumanMessage

app = FastAPI()
memory = MemorySaver()

agent = create_react_agent(
    model=llm,
    tools=file_tools,
    checkpointer=memory,
    debug=False,
)

class EchoReq(BaseModel):
    text: str

class QuestionReq(BaseModel):
    question: str

@app.get("/healthz")
def healthz():
    return {"ok": True}

@app.post("/echo")
def echo(req: EchoReq):
    return {"echo": req.text}

def sse_event(data: dict, event: str = "delta") -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"

def _json_default(o):
    # 优先：Pydantic v2
    if hasattr(o, "model_dump"):
        try:
            return o.model_dump()
        except:
            pass

    # Pydantic v1
    if hasattr(o, "dict"):
        try:
            return o.dict()
        except:
            pass

    # LangChain message（ToolMessage/AIMessage/HumanMessage 都有 content）
    if hasattr(o, "content"):
        return {
            "type": o.__class__.__name__,
            "content": getattr(o, "content", None),
            "name": getattr(o, "name", None),
            "tool_call_id": getattr(o, "tool_call_id", None),
        }

    # 兜底
    return str(o)

def sse(event: str, data: dict) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False, default=_json_default)}\n\n"

class AgentReq(BaseModel):
    question: str
    thread_id: Optional[str] = "default"

def to_text(x, limit=8000):
    if x is None:
        return ""
    # ToolMessage / BaseMessage
    if hasattr(x, "content"):
        x = getattr(x, "content", "")
    s = str(x)
    if len(s) > limit:
        return s[:limit] + "\n...[truncated]..."
    return s

@app.post("/debug/stream")
async def debug_stream(req: AgentReq):
    async def gen() -> AsyncGenerator[str, None]:
        yield sse("status", {"stage": "start", "thread_id": req.thread_id})

        tool_seq = 0
        tool_start_ts: dict[int, float] = {}

        try:
            async for ev in agent.astream_events(
                {"messages": [HumanMessage(content=req.question)]},
                config={"configurable": {"thread_id": req.thread_id}},
                version="v2",
            ):
                etype = ev.get("event")

                if etype == "on_chat_model_stream":
                    chunk = ev["data"]["chunk"]
                    delta = getattr(chunk, "content", "") or ""
                    if delta:
                        yield sse("delta", {"delta": delta})

                elif etype == "on_tool_start":
                    tool_seq += 1
                    tid = tool_seq
                    tool_start_ts[tid] = time.time()

                    tool_input = ev["data"].get("input")
                    # input 也可能是复杂对象，先转文本（或直接让 sse default 兜底）
                    yield sse("tool", {
                        "stage": "start",
                        "id": tid,
                        "name": ev.get("name"),
                        "input": to_text(tool_input, 2000),
                    })

                elif etype == "on_tool_end":
                    tid = tool_seq
                    start = tool_start_ts.get(tid)
                    elapsed_ms = int((time.time() - start) * 1000) if start else None

                    output = ev["data"].get("output")
                    yield sse("tool", {
                        "stage": "end",
                        "id": tid,
                        "name": ev.get("name"),
                        "output": to_text(output, 8000),
                        "elapsed_ms": elapsed_ms,
                    })

            yield sse("done", {"done": True})

        except Exception as e:
            yield sse("error", {"error": str(e)})

    return StreamingResponse(gen(), media_type="text/event-stream")
