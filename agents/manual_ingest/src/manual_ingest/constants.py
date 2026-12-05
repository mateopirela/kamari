"""Fixed constants shared by every pipeline stage."""

PIPELINE_VERSION = 1

# Inbox scanning
SCAN_INTERVAL_S = 30
FILE_MIN_AGE_S = 10
IGNORE_SUFFIXES = (".part", ".tmp")

# Limits
MAX_FILE_BYTES = 200 * 1024 * 1024
MAX_PAGES = 3000
LOW_TEXT_CHARS = 200

# Chunking
CHUNK_TARGET_TOKENS = 500
CHUNK_OVERLAP_TOKENS = 60
PARTS_ROWS_PER_GROUP = 15
ERROR_ROWS_PER_GROUP = 8

# Embedding
EMBED_BATCH = 64

# Step leases (seconds)
LEASE_PARSE_S = 900
LEASE_OCR_S = 7200
LEASE_CHUNK_S = 600
LEASE_EMBED_S = 1800
LEASE_PUBLISH_S = 300

# Redis broker and result backend
VISIBILITY_TIMEOUT_S = 10800

# Retrieval
RRF_K = 60
CANDIDATE_POOL = 50
DEFAULT_K = 8

# Retries
MAX_TRANSIENT_RETRIES = 5
REAP_MAX_ATTEMPTS = 20

# Ops
REAP_INTERVAL_S = 300

# Statuses
IN_PROGRESS_STATUSES = ("queued", "parsing", "ocr", "chunking", "embedding", "publishing")
TERMINAL_STATUSES = ("indexed", "superseded", "failed", "skipped")
STATUSES = IN_PROGRESS_STATUSES + TERMINAL_STATUSES
STEP_ORDER = ("queued", "parsing", "ocr", "chunking", "embedding", "publishing")

# Vocabularies
DOC_KINDS = ("service", "service_parts", "owner")
KIND_FAMILIES = ("service", "owner")
KIND_CODE_TO_DOC_KIND = {"sm": "service", "spm": "service_parts", "om": "owner"}

SEED_BRAND_CODES = {
    "FM": "Frymaster",
    "HOS": "Hoshizaki",
    "ICE": "Ice-O-Matic",
    "MCHF": "Merrychef",
    "TBC": "TurboChef",
}
