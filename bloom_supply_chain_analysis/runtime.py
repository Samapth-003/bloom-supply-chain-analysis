"""Bloom data contract v1. Vendored so this repository can run alone."""

import hmac
import json
import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Annotated

from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    HttpUrl,
    StringConstraints,
    TypeAdapter,
    field_validator,
)

IST = timezone(timedelta(hours=5, minutes=30))
Short = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)
]
Key = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$")]
Entity = Annotated[str, StringConstraints(pattern=r"^[A-Z0-9][A-Z0-9.-]{0,31}$")]
Number = Annotated[float, Field(ge=0, le=1e16)]
Percent = Annotated[float, Field(ge=0, le=100)]


class BaseRecord(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        allow_inf_nan=False,
        str_max_length=5000,
        strict=True,
    )
    uid: Key
    entity: Entity
    at: AwareDatetime
    source: Short
    url: HttpUrl | None = None

    @field_validator("at", mode="before")
    @classmethod
    def timestamp(cls, value):
        if isinstance(value, str):
            value = datetime.fromisoformat(value)
        return value

    @field_validator("at")
    @classmethod
    def utc(cls, value):
        return value.astimezone(timezone.utc)

    @field_validator("url", mode="before")
    @classmethod
    def link(cls, value):
        if value is None:
            return None
        link = HttpUrl(value)
        if link.username or link.password:
            raise ValueError("Source URLs cannot contain credentials")
        return link


def validate_batch(model, rows):
    if not isinstance(rows, list) or not 1 <= len(rows) <= 5000:
        raise ValueError("Expected an array of 1 to 5000 records")
    items = TypeAdapter(list[model]).validate_python(rows)
    unique = {}
    for row in items:
        key = (row.entity, row.uid)
        if key in unique and unique[key] != row:
            raise ValueError("Conflicting rows share an entity and uid")
        unique[key] = row
    return sorted(unique.values(), key=lambda r: (r.at, r.uid), reverse=True)


@contextmanager
def connection(path):
    db = sqlite3.connect(path, timeout=5)
    try:
        with db:
            yield db
    finally:
        db.close()


def build(model, analyze, module, version, path, secret, demo=False):
    from fastapi import Depends, FastAPI, Header, HTTPException, Query
    from pydantic import ValidationError

    if len(secret) < 32 or not secret.isascii():
        raise ValueError("Set a unique SERVICE_KEY of at least 32 ASCII characters")
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    with connection(path) as db:
        db.executescript("""
          PRAGMA journal_mode=WAL;
          CREATE TABLE IF NOT EXISTS ownership(module TEXT PRIMARY KEY, demo INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS records(
            entity TEXT, uid TEXT, ts REAL, body TEXT NOT NULL, collected TEXT NOT NULL,
            PRIMARY KEY(entity,uid));
          CREATE INDEX IF NOT EXISTS by_time ON records(ts DESC,uid DESC);
          CREATE INDEX IF NOT EXISTS entity_time ON records(entity,ts DESC,uid DESC);
        """)
        db.execute("BEGIN IMMEDIATE")
        owner = db.execute("SELECT * FROM ownership").fetchone()
        if owner and owner != (module, int(demo)):
            raise ValueError("Database belongs to another module or data mode")
        if not owner:
            db.execute("INSERT INTO ownership VALUES(?,?)", (module, int(demo)))

    def ingest(rows):
        items = validate_batch(model, rows)
        now = datetime.now(timezone.utc).isoformat()
        with connection(path) as db:
            db.execute("BEGIN IMMEDIATE")
            for item in items:
                if module == "19" and item.reply_to:
                    found = db.execute(
                        "SELECT 1 FROM records WHERE entity=? AND uid=?",
                        (item.entity, item.reply_to),
                    ).fetchone()
                    if not found:
                        raise ValueError(
                            "Reply must reference a saved message in this room"
                        )
                sql = """INSERT INTO records VALUES (?,?,?,?,?)
                         ON CONFLICT(entity,uid) DO UPDATE SET ts=excluded.ts,
                         body=excluded.body,collected=excluded.collected
                         WHERE records.body != excluded.body"""
                if module == "19":
                    sql = "INSERT OR IGNORE INTO records VALUES (?,?,?,?,?)"
                    existing = db.execute(
                        "SELECT body FROM records WHERE entity=? AND uid=?",
                        (item.entity, item.uid),
                    ).fetchone()
                    if existing and existing[0] != item.model_dump_json():
                        raise ValueError("Messages are immutable")
                db.execute(
                    sql,
                    (
                        item.entity,
                        item.uid,
                        item.at.timestamp(),
                        item.model_dump_json(),
                        now,
                    ),
                )
            return {"received": len(rows), "changed": db.total_changes}

    if demo:
        with connection(path) as db:
            empty = not db.execute("SELECT 1 FROM records LIMIT 1").fetchone()
        if empty:
            ingest(
                json.loads(
                    Path(model_file(model)).with_name("sample.json").read_text("utf8")
                )
            )

    def require(authorization: str = Header("")):
        if not hmac.compare_digest(
            authorization.encode(), ("Bearer " + secret).encode()
        ):
            raise HTTPException(401, "Invalid service key")

    app = FastAPI(title="Bloom Supply Chain Analysis", version=version, redoc_url=None)
    protected = [Depends(require)]

    @app.get("/healthz")
    def health():
        with connection(path) as db:
            db.execute("SELECT 1 FROM records LIMIT 1")
        return {"module": module, "api": 1, "version": version, "demo": demo}

    @app.get("/v1/schema", dependencies=protected)
    def schema():
        return model.model_json_schema()

    @app.post("/v1/ingest", dependencies=protected)
    def submit(rows: list[dict]):
        try:
            return ingest(rows)
        except ValidationError as exc:
            err = exc.errors(include_input=False, include_context=False)[0]
            raise HTTPException(422, f"{err['loc']}: {err['msg']}") from exc
        except (ValueError, OverflowError) as exc:
            raise HTTPException(422, str(exc)) from exc

    @app.get("/v1/view", dependencies=protected)
    def view(
        entity: Entity | None = None,
        limit: int = Query(2000, ge=1, le=5000),
        offset: int = Query(0, ge=0),
    ):
        where = " WHERE entity=?" if entity else ""
        args = (entity,) if entity else ()
        with connection(path) as db:
            db.execute("BEGIN")
            total = db.execute("SELECT count(*) FROM records" + where, args).fetchone()[
                0
            ]
            raw = db.execute(
                "SELECT body,collected FROM records"
                + where
                + " ORDER BY ts DESC,uid DESC,entity LIMIT ? OFFSET ?",
                (*args, limit, offset),
            ).fetchall()
        data = [model.model_validate_json(row[0]) for row in raw]
        return {
            "module": module,
            "api": 1,
            "version": version,
            "demo": demo,
            "total": total,
            "offset": offset,
            "more": offset + len(raw) < total,
            "collected": max((r[1] for r in raw), default=None),
            "records": data,
            "summary": analyze(data),
        }

    return app


def model_file(model):
    import inspect

    return inspect.getfile(model)


def serve(model, analyze, module, version):
    import uvicorn

    app = build(
        model,
        analyze,
        module,
        version,
        os.getenv("MODULE_DB", "data/module.db"),
        os.getenv("SERVICE_KEY", ""),
        os.getenv("DEMO") == "1",
    )
    uvicorn.run(
        app,
        host=os.getenv("BIND", "127.0.0.1"),
        port=int(os.getenv("PORT", "8316")),
        log_level="warning",
    )
