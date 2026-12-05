"""Local durable memory. Production hosts must supply an authorized scope.

Only technician observations enter working memory. Answers remain audit records,
never retrieval knowledge. SQLite transactions protect reservation and commit.
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

from .contracts import Request, Response
from .knowledge import identity


class MemoryConflict(Exception):
    pass


@dataclass(frozen=True)
class Reservation:
    token: str
    version: int
    observations: tuple[str, ...] = ()
    replay: Response | None = None


class RepairMemoryStore(Protocol):
    def reserve(self, scope: str, request: Request) -> Reservation: ...
    def commit(
        self, scope: str, request: Request, reservation: Reservation, response: Response,
    ) -> None: ...
    def release(self, scope: str, request: Request, reservation: Reservation) -> None: ...


class SQLiteMemory:
    def __init__(self, path: Path, *, lease_seconds: float = 120) -> None:
        self.path = path
        self.lease_seconds = lease_seconds
        path.parent.mkdir(parents=True, exist_ok=True)
        with self._db() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS turns (
                    scope TEXT, repair TEXT, request TEXT, digest TEXT NOT NULL,
                    token TEXT NOT NULL, expires REAL NOT NULL, response TEXT, input_json TEXT,
                    PRIMARY KEY (scope, repair, request)
                );
                CREATE TABLE IF NOT EXISTS repairs (
                    scope TEXT, repair TEXT, equipment TEXT NOT NULL,
                    version INTEGER NOT NULL, observations TEXT NOT NULL,
                    PRIMARY KEY (scope, repair)
                );
            """)
            columns = {row[1] for row in db.execute("PRAGMA table_info(turns)")}
            if "input_json" not in columns:
                db.execute("ALTER TABLE turns ADD COLUMN input_json TEXT")
        path.chmod(0o600)

    def _db(self) -> sqlite3.Connection:
        return sqlite3.connect(self.path, timeout=5)

    def reserve(self, scope: str, request: Request) -> Reservation:
        digest = hashlib.sha256(request.model_dump_json().encode()).hexdigest()
        key = (scope, request.repair_id, request.request_id)
        with self._db() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                "SELECT digest, response, expires FROM turns "
                "WHERE scope=? AND repair=? AND request=?", key,
            ).fetchone()
            if row:
                if row[0] != digest:
                    raise MemoryConflict("request_id reused with changed input")
                if row[1]:
                    return Reservation("", 0, replay=Response.model_validate_json(row[1]))
                if row[2] > time.time():
                    raise MemoryConflict("this turn is already in progress")
            state = db.execute(
                "SELECT equipment, version, observations FROM repairs WHERE scope=? AND repair=?",
                (scope, request.repair_id),
            ).fetchone()
            equipment = identity(
                (request.equipment.brand or "") + ":" + request.equipment.model_number
            )
            observations = tuple(json.loads(state[2])) if state and state[0] == equipment else ()
            version = state[1] if state else 0
            token = str(uuid.uuid4())
            db.execute(
                "INSERT OR REPLACE INTO turns "
                "(scope, repair, request, digest, token, expires, response, input_json) "
                "VALUES (?, ?, ?, ?, ?, ?, NULL, ?)",
                (*key, digest, token, time.time() + self.lease_seconds, request.model_dump_json()),
            )
            return Reservation(token, version, observations)

    def commit(
        self, scope: str, request: Request, reservation: Reservation, response: Response,
    ) -> None:
        with self._db() as db:
            db.execute("BEGIN IMMEDIATE")
            turn = db.execute(
                "SELECT token FROM turns WHERE scope=? AND repair=? AND request=?",
                (scope, request.repair_id, request.request_id),
            ).fetchone()
            state = db.execute(
                "SELECT version FROM repairs WHERE scope=? AND repair=?",
                (scope, request.repair_id),
            ).fetchone()
            if not turn or turn[0] != reservation.token:
                raise MemoryConflict("turn reservation expired or was replaced")
            if (state[0] if state else 0) != reservation.version:
                raise MemoryConflict("repair changed during this turn; retry with fresh context")
            observations = list(dict.fromkeys([
                *reservation.observations, *request.observations, request.question,
            ]))
            # Bounded working memory; full per-turn request/answer remains in the audit row.
            observations = observations[-20:]
            while sum(map(len, observations)) > 12000:
                observations.pop(0)
            equipment = identity(
                (request.equipment.brand or "") + ":" + request.equipment.model_number
            )
            db.execute(
                "INSERT OR REPLACE INTO repairs VALUES (?, ?, ?, ?, ?)",
                (scope, request.repair_id, equipment, reservation.version + 1,
                 json.dumps(observations)),
            )
            db.execute(
                "UPDATE turns SET response=?, expires=0 "
                "WHERE scope=? AND repair=? AND request=? AND token=?",
                (response.model_dump_json(), scope, request.repair_id,
                 request.request_id, reservation.token),
            )

    def release(self, scope: str, request: Request, reservation: Reservation) -> None:
        with self._db() as db:
            db.execute(
                "DELETE FROM turns WHERE scope=? AND repair=? AND request=? "
                "AND token=? AND response IS NULL",
                (scope, request.repair_id, request.request_id, reservation.token),
            )
