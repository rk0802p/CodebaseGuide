from fastapi import FastAPI

app = FastAPI()


@app.get("/items")
async def list_items():
    """List available items."""
    return {"items": []}
