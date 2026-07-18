from __future__ import annotations

import contextlib

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.router import api_router
from app.core.config import get_settings
from app.db.session import lifespan as db_lifespan
from app.mcp_server import McpAuthMiddleware, mcp


settings = get_settings()


@contextlib.asynccontextmanager
async def lifespan(app: FastAPI):
    async with contextlib.AsyncExitStack() as stack:
        await stack.enter_async_context(db_lifespan(app))
        await stack.enter_async_context(mcp.session_manager.run())
        yield


app = FastAPI(title=settings.project_name, lifespan=lifespan, redirect_slashes=False)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_methods=["*"],
    allow_headers=["*"],
    allow_credentials=True,
)
app.add_middleware(McpAuthMiddleware, api_key=settings.mcp_api_key)


@app.get("/health")
async def health():
    return {"status": "ok"}


app.include_router(api_router, prefix=settings.api_prefix)
# Mounted at root, not "/mcp": Starlette's Mount always requires a trailing
# slash before matching a sub-route, so Mount("/mcp") would 404 on the bare
# "/mcp" path most MCP clients use. FastMCP's own streamable_http_path
# ("/mcp") supplies the exact path instead, and McpAuthMiddleware gates it.
app.mount("/", mcp.streamable_http_app())
