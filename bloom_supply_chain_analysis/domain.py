from collections import defaultdict

from pydantic import model_validator

from .runtime import BaseRecord, Entity, Short


class Record(BaseRecord):
    customer: Entity
    product: Short

    @model_validator(mode="after")
    def distinct(self):
        if self.entity == self.customer:
            raise ValueError("The supplier and customer must be distinct")
        return self


def analyze(rows):
    """Directed edges run from supplying entity to customer."""
    up, down = defaultdict(set), defaultdict(set)
    for r in rows:
        down[r.entity].add(r.customer)
        up[r.customer].add(r.entity)
    return {
        node: dict(
            suppliers=sorted(up[node]),
            customers=sorted(down[node]),
            second_tier_suppliers=sorted(
                {s for a in up[node] for s in up[a]} - up[node] - {node}
            ),
        )
        for node in sorted(set(up) | set(down))
    }
