from dataclasses import dataclass

TASK_PREFIX = "T-"


@dataclass
class Task:
    """Represents a unit of onboarding work."""

    id: str
    title: str

    def label(self) -> str:
        """Return formatted task label."""
        return f"{TASK_PREFIX}{self.id}: {self.title}"
