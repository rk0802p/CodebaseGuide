import os
from .models import Task


def _format(text: str) -> str:
    return text.strip()


async def run_task(task: Task) -> str:
    """Execute a task and return its formatted label."""
    env = os.getenv("ENV", "dev")
    return _format(f"[{env}] {task.label()}")
