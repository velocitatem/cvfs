from __future__ import annotations

import os

import uvicorn


def main() -> None:
    port = int(os.getenv("BACKEND_PORT", "9812"))
    uvicorn.run("app.main:app", host="0.0.0.0", port=port, reload=True)


if __name__ == "__main__":
    main()
