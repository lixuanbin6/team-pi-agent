# mem0 OSS REST server (minimal): /search GET/POST /memories DELETE /memories/{id}
# 复用 Hermes venv 的 mem0 SDK + 本机 qdrant；LLM/embedder 走 GLM（mem0.json 已配）
# 用法: venv/bin/python mem0_server.py [port] [collection]
import json, os, sys

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8050
COLLECTION = sys.argv[2] if len(sys.argv) > 2 else "mem0-team-pi"
QDRANT_URL = os.environ.get("MEM0_QDRANT_URL", "http://127.0.0.1:6333")
GLM_BASE = os.environ.get("MEM0_GLM_BASE", "https://open.bigmodel.cn/api/paas/v4")
GLM_MODEL = os.environ.get("MEM0_GLM_MODEL", "glm-4-flash")
EMBED_MODEL = os.environ.get("MEM0_EMBED_MODEL", "embedding-3")
EMBED_DIMS = int(os.environ.get("MEM0_EMBED_DIMS", "2048"))  # GLM embedding-3 实测 2048

# 独立自持：凭据从 ~/.pi/workspaces/.env 读智谱 key（GLM_API_KEY → ZAI_API_KEY → Z_AI_API_KEY），不依赖 Hermes
def _glm_key() -> str:
    names = ("GLM_API_KEY", "ZAI_API_KEY", "Z_AI_API_KEY")
    for p in (os.path.expanduser("~/.pi/workspaces/.env"), os.path.expanduser("~/.pi/workspaces/pi-workflows/.env")):
        if not os.path.exists(p):
            continue
        found = {}
        for line in open(p):
            m = line.strip()
            if "=" in m and not m.startswith("#"):
                k, v = m.split("=", 1)
                found[k.strip()] = v.strip()
        for n in names:
            if found.get(n):
                return found[n]
    sys.exit(f"no zhipu key ({', '.join(names)}) in ~/.pi/workspaces/.env")

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
from mem0 import Memory

_key = _glm_key()
_cfg = {
    "llm": {"provider": "openai", "config": {"model": GLM_MODEL, "openai_base_url": GLM_BASE, "api_key": _key}},
    "embedder": {"provider": "openai", "config": {"model": EMBED_MODEL, "openai_base_url": GLM_BASE, "api_key": _key, "embedding_dims": EMBED_DIMS}},
    "vector_store": {"provider": "qdrant", "config": {"url": QDRANT_URL, "collection_name": COLLECTION, "embedding_model_dims": EMBED_DIMS}},
    # 抽取纪律：保留中文原话与术语，禁止英译叙述；只存事实/纠偏/约定，不存任务进度；条目自带分类+功能模块标签
    "custom_instructions": (
        "用简体中文提炼记忆条目，保持用户原话的措辞与项目术语（工单号、表名、字段名、类名原样保留）。"
        "禁止翻译成英文叙述句。只存长期有效的事实、纠偏与约定；"
        "禁止存任务进度（如\u201c已提交\u201d\u201c等待验收\u201d\u201c修复完成\u201d类）。"
        "每条一句话，且必须以【分类|功能】开头——分类固定五选一：SQL/数据库、流程/工单、日志/排查、环境/工具、约定/其他；"
        "功能取条目涉及的业务功能模块名（如 岗位映射、金额分摊、标签快照），没有明确功能时写 通用。"
    ),
    "version": "v1.1",
}
memory = Memory.from_config(_cfg)
app = FastAPI()

class SearchReq(BaseModel):
    query: str
    filters: dict = {}
    limit: int = 6

class AddReq(BaseModel):
    messages: list
    user_id: str
    metadata: dict | None = None

@app.get("/")
def root(): return {"status": "ok", "collection": COLLECTION}

@app.post("/search")
def search(req: SearchReq):
    uid = (req.filters or {}).get("user_id")
    if not uid:
        raise HTTPException(400, "filters.user_id required")
    r = memory.search(req.query, filters={"user_id": uid}, top_k=req.limit)
    items = r.get("results", r) if isinstance(r, dict) else r
    return {"results": items}

@app.get("/memories")
def list_memories(user_id: str = "", limit: int = 50):
    if not user_id:
        raise HTTPException(400, "user_id required")
    # mem0 OSS Memory.get_all / search 的条数参数是 top_k（默认 20）；传 limit= 会落进 **kwargs 被忽略，
    # qdrant 里几百条只回 20 就是这个原因（2026-11-13 UI 只显 20 条的根因）
    r = memory.get_all(filters={"user_id": user_id}, top_k=limit)
    items = r.get("results", r) if isinstance(r, dict) else r
    return {"results": items}

@app.post("/memories")
def add_memories(req: AddReq):
    r = memory.add(req.messages, user_id=req.user_id, metadata=req.metadata or {})
    return r

@app.delete("/memories/{memory_id}")
def delete_memory(memory_id: str):
    memory.delete(memory_id)
    return {"ok": True}

import uvicorn
uvicorn.run(app, host="127.0.0.1", port=PORT, log_level="warning")
