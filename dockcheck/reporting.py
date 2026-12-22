import json
from dataclasses import dataclass
from datetime import UTC, datetime

from .checks import get_completed


@dataclass
class CheckReport:
    generatedAt: datetime
    content: bytes

    @classmethod
    def build(cls, check):
        now = datetime.now(UTC)
        return cls(
            now,
            json.dumps(
                dict(check, generatedAt=now), ensure_ascii=False, indent=2, default=str
            ).encode(),
        )


def export(owner_id, check_id):
    return CheckReport.build(get_completed(owner_id, check_id))
