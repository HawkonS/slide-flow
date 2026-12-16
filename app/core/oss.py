"""Alibaba Cloud OSS asset storage.

PPT and preview PNGs are persisted as OSS objects.  Local files are only used
as short-lived working files while an upload is being validated or while an
export is being assembled.
"""

from __future__ import annotations

from app.config import settings
from pathlib import Path
from typing import BinaryIO
import logging
import mimetypes
import os
import re
import tempfile
import threading
import time
import uuid
from urllib.parse import urlparse

try:  # Keep the application importable for local unit tests without OSS.
    import oss2
except ImportError:  # pragma: no cover - exercised only in minimal dev envs
    oss2 = None  # type: ignore[assignment]


OSS_REF_PREFIX = "oss://"
logger = logging.getLogger(__name__)


class StorageConfigurationError(RuntimeError):
    """Raised when the configured OSS backend cannot be used.

    This is deliberately distinct from transient OSS/network failures.  HTTP
    callers can turn it into a clear 503 response instead of exposing a bare
    500, while background jobs can still record the task as failed.
    """


class StorageUnavailableError(RuntimeError):
    """Raised when the configured OSS service cannot be reached temporarily.

    The original SDK exception is kept as ``__cause__`` for logs, while the
    exception itself contains only a safe, user-facing message.
    """


STORAGE_UNAVAILABLE_MESSAGE = "对象存储暂时不可用，请稍后重试；如持续失败，请联系管理员检查 OSS 网络"
INTERNAL_ENDPOINT_COOLDOWN_SECONDS = 60
WORKER_UPLOAD_MODES = {"public", "internal"}
# A Windows render node inside the same region uploads through the internal
# endpoint; the public endpoint is outbound-rate-limited per instance and was
# measured at 0.68 MB/s versus 28.7 MB/s on the internal path.
DEFAULT_WORKER_UPLOAD_MODE = "public"
# Request bodies are staged locally; only final assets go to OSS. Objects at
# or above this size use OSS multipart/resumable upload instead of a single
# PutObject, whose 5 GiB ceiling is below the 10 GiB import allowance.
OSS_MULTIPART_THRESHOLD_BYTES = 100 * 1024 * 1024
OSS_MULTIPART_PART_SIZE_BYTES = 16 * 1024 * 1024
OSS_MULTIPART_THREADS = 4
# oss2 passes its ``connect_timeout`` value straight to requests' timeout.
# A scalar applies to both connect and read, so a slow but healthy large
# transfer would get aborted after 3 seconds of no received byte. Keep the
# connect budget from settings and use this (env-tunable) read budget instead.
OSS_DEFAULT_READ_TIMEOUT_SECONDS = 60
OSS_READ_TIMEOUT_ENV = "SLIDE_FLOW_OSS_READ_TIMEOUT_SECONDS"
OSS_MULTIPART_THREADS_ENV = "SLIDE_FLOW_OSS_MULTIPART_THREADS"
OSS_RESUME_DIR_ENV = "SLIDE_FLOW_OSS_RESUME_DIR"
# OSS service endpoints may have one bucket label (3-63 characters).
_INTERNAL_OSS_HOST_RE = re.compile(
    r"(?:[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\.)?"
    r"oss-[a-z0-9]+(?:-[a-z0-9]+)*-internal\.aliyuncs\.com"
)


def _env_positive_int(name: str, default: int, *, maximum: int | None = None) -> int:
    raw = os.getenv(name, "").strip()
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return default
    if value < 1:
        return default
    return min(value, maximum) if maximum is not None else value


def _oss_read_timeout_seconds() -> int:
    """Per-read budget; override with ``SLIDE_FLOW_OSS_READ_TIMEOUT_SECONDS``."""
    return _env_positive_int(
        OSS_READ_TIMEOUT_ENV, OSS_DEFAULT_READ_TIMEOUT_SECONDS, maximum=3600,
    )


def _oss_multipart_threads() -> int:
    """Multipart concurrency (1-8); override with ``SLIDE_FLOW_OSS_MULTIPART_THREADS``."""
    return _env_positive_int(OSS_MULTIPART_THREADS_ENV, OSS_MULTIPART_THREADS, maximum=8)


def _oss_resumable_store():
    """Keep resumable upload state in a writable temp directory, not ``$HOME``."""
    root = os.getenv(OSS_RESUME_DIR_ENV, "").strip() or os.path.join(
        tempfile.gettempdir(), "slide-flow-oss-resume",
    )
    return oss2.ResumableStore(root=root)


def _oss_connection_pool_size() -> int:
    """Size one endpoint's keep-alive pool for this process's worker threads."""
    try:
        configured = int(getattr(settings, "thread_pool_size", 20))
    except (TypeError, ValueError):
        configured = 20
    return max(10, configured + 8)


def is_oss_ref(value: str | None) -> bool:
    return bool(value and value.startswith(OSS_REF_PREFIX))


def oss_key(value: str) -> str:
    if not is_oss_ref(value):
        return value
    body = value[len(OSS_REF_PREFIX):]
    bucket, separator, key = body.partition("/")
    if not bucket or not separator or not key:
        raise ValueError(f"非法 OSS 对象引用: {value!r}")
    configured_bucket = settings.oss_bucket.strip()
    if configured_bucket and bucket != configured_bucket:
        raise ValueError("OSS 对象引用的 Bucket 与当前配置不一致")
    return key


def oss_ref(key: str) -> str:
    return f"{OSS_REF_PREFIX}{settings.oss_bucket}/{key.lstrip('/')}"


def _content_type(path: Path) -> str:
    return mimetypes.guess_type(path.name)[0] or "application/octet-stream"


def _is_cname(endpoint: str) -> bool:
    host = urlparse(endpoint).hostname or endpoint.split("/", 1)[0]
    return not (host == "oss.aliyuncs.com" or host.endswith(".aliyuncs.com"))


def _is_internal_endpoint(endpoint: str) -> bool:
    if not endpoint:
        return False
    host = (urlparse(endpoint if "://" in endpoint else f"https://{endpoint}").hostname or "").lower()
    # A DNS root dot does not change the host; match the whole OSS hostname.
    return _INTERNAL_OSS_HOST_RE.fullmatch(host.removesuffix(".")) is not None


def public_asset_origin() -> str | None:
    """Return the exact browser origin used by generated OSS URLs for CSP."""
    endpoint = (settings.oss_public_endpoint or settings.oss_endpoint).strip()
    if not endpoint:
        return None
    parsed = urlparse(endpoint if "://" in endpoint else f"https://{endpoint}")
    if not parsed.hostname:
        return None
    port = f":{parsed.port}" if parsed.port else ""
    if not _is_cname(endpoint) and not settings.oss_bucket:
        return None
    host = parsed.hostname if _is_cname(endpoint) else f"{settings.oss_bucket}.{parsed.hostname}"
    return f"{parsed.scheme or 'https'}://{host}{port}"


class OSSStorage:
    """Small synchronous OSS facade used from FastAPI worker threads."""

    def __init__(self) -> None:
        self._bucket = None
        self._fallback_bucket = None
        self._public_bucket = None
        self._worker_upload_bucket = None
        self._health_lock = threading.Lock()
        self._health_cache: dict[str, object] | None = None
        self._health_checked_monotonic = 0.0
        self._endpoint_lock = threading.Lock()
        self._internal_cooldown_endpoint: tuple[str, str] | None = None
        self._internal_cooldown_until = 0.0

    @property
    def enabled(self) -> bool:
        return settings.storage_backend.lower() == "oss"

    def configuration_error(self) -> str | None:
        """Return a user-actionable configuration error, if any.

        OSS remains mandatory whenever ``storage.backend=oss``.  This helper
        only validates configuration; it never silently switches to local
        storage and never performs a network request.
        """
        if not self.enabled:
            if settings.storage_backend.strip().lower() != "local":
                return "storage.backend 只能配置为 local 或 oss"
            return None
        if oss2 is None:
            return "OSS 存储未安装，请先安装 oss2 依赖"
        if not settings.oss_endpoint or not settings.oss_bucket:
            return "OSS 未配置完整，请填写 oss.endpoint 和 oss.bucket"
        public_endpoint = self._normalise_endpoint(settings.oss_public_endpoint)
        internal_endpoint = self._normalise_endpoint(settings.oss_internal_endpoint)
        external_endpoint = self._normalise_endpoint(settings.oss_endpoint)
        if _is_internal_endpoint(external_endpoint):
            return "oss.endpoint 必须是外网回退地址，不能填写 OSS 内网 Endpoint"
        if public_endpoint and _is_internal_endpoint(public_endpoint):
            return "oss.public_endpoint 不能使用 OSS 内网 Endpoint，请填写浏览器可访问的外网地址"
        if internal_endpoint and internal_endpoint == external_endpoint:
            return "oss.endpoint 必须是外网回退地址，不能与 oss.internal_endpoint 相同"
        worker_mode = self.worker_upload_mode()
        if (settings.oss_worker_endpoint or "").strip().lower() not in WORKER_UPLOAD_MODES | {""}:
            return "oss.worker_endpoint 只能配置为 public 或 internal"
        if worker_mode == "internal" and not internal_endpoint:
            return "oss.worker_endpoint=internal 需要同时配置 oss.internal_endpoint"
        if bool(settings.oss_access_key_id) != bool(settings.oss_access_key_secret):
            return "OSS AccessKey ID 和 Secret 必须同时配置"
        if not settings.oss_access_key_id and not os.getenv("ALIBABA_CLOUD_RAM_ROLE_NAME", "").strip():
            return (
                "OSS 未配置凭证，请设置 ALIBABA_CLOUD_ACCESS_KEY_ID/"
                "ALIBABA_CLOUD_ACCESS_KEY_SECRET，或设置 ALIBABA_CLOUD_RAM_ROLE_NAME"
            )
        return None

    def ensure_configured(self) -> None:
        """Fail fast for OSS uploads without changing the selected backend."""
        error = self.configuration_error()
        if error:
            raise StorageConfigurationError(error)

    def health_status(self) -> dict[str, object]:
        """Return a short-lived authenticated connectivity snapshot."""
        # Storage backend changes can be applied in-process by tests or config
        # reloads. Never serve an OSS result while local storage is selected.
        if not self.enabled:
            return self._probe_health()
        now = time.monotonic()
        with self._health_lock:
            if self._health_cache is not None and now - self._health_checked_monotonic < 10:
                return dict(self._health_cache)
            result = self._probe_health()
            self._health_cache = result
            self._health_checked_monotonic = now
            return dict(result)

    def _probe_health(self) -> dict[str, object]:
        if not self.enabled:
            if settings.storage_backend.strip().lower() == "local":
                return {
                    "status": "disabled",
                    "endpoint_type": None,
                    "message": "当前使用本地存储",
                    "checked_at": time.time(),
                }
            return {
                "status": "misconfigured",
                "endpoint_type": None,
                "message": self.configuration_error() or "storage.backend 配置无效",
                "checked_at": time.time(),
            }
        try:
            self.ensure_configured()
            # ``get_bucket_info`` is a metadata-only request and does not read
            # user content. It validates credentials, endpoint and bucket ACL.
            primary = self._require_bucket()
            endpoint_type: str | None = None

            def check_bucket(bucket):
                nonlocal endpoint_type
                bucket.get_bucket_info()
                endpoint_type = "internal" if bucket is primary and self._normalise_endpoint(settings.oss_internal_endpoint) else "external"

            self._with_endpoint_fallback("health check", check_bucket)
            return {
                "status": "connected",
                "endpoint_type": endpoint_type,
                "message": f"OSS 连接正常（{'内网' if endpoint_type == 'internal' else '外网'}）",
                "checked_at": time.time(),
            }
        except StorageConfigurationError as exc:
            return {"status": "misconfigured", "endpoint_type": None, "message": str(exc), "checked_at": time.time()}
        except Exception:
            logger.warning("OSS health check failed", exc_info=False)
            return {
                "status": "disconnected",
                "endpoint_type": None,
                "message": STORAGE_UNAVAILABLE_MESSAGE,
                "checked_at": time.time(),
            }

    def reset_health_cache(self) -> None:
        """Discard the cached snapshot after configuration changes or in tests."""
        with self._health_lock:
            self._health_cache = None
            self._health_checked_monotonic = 0.0

    def _require_bucket(self):
        if not self.enabled:
            raise StorageConfigurationError("当前未启用 OSS 存储，请检查 storage.backend")
        self.ensure_configured()
        if self._bucket is None:
            self._bucket = self._build_bucket(self._primary_endpoint())
        return self._bucket

    @staticmethod
    def _normalise_endpoint(endpoint: str) -> str:
        return endpoint.strip().rstrip("/")

    def _primary_endpoint(self) -> str:
        return self._normalise_endpoint(settings.oss_internal_endpoint or settings.oss_endpoint)

    def _fallback_endpoint(self) -> str | None:
        """Return the public service endpoint only when an internal endpoint is configured."""
        primary = self._primary_endpoint()
        external = self._normalise_endpoint(settings.oss_endpoint)
        if not external or external == primary:
            return None
        return external

    def _build_bucket(self, endpoint: str):
        auth = self._auth()
        timeout = (
            max(1, int(settings.oss_connect_timeout_seconds)),
            _oss_read_timeout_seconds(),
        )
        return oss2.Bucket(
            auth,
            endpoint,
            settings.oss_bucket,
            is_cname=_is_cname(endpoint),
            connect_timeout=timeout,
            session=oss2.http.Session(pool_size=_oss_connection_pool_size()),
        )

    def _fallback_bucket_or_none(self):
        endpoint = self._fallback_endpoint()
        if endpoint is None:
            return None
        if self._fallback_bucket is None:
            self._fallback_bucket = self._build_bucket(endpoint)
        return self._fallback_bucket

    def _internal_endpoint_is_cooling_down(self) -> bool:
        fallback = self._fallback_endpoint()
        if fallback is None:
            return False
        endpoints = (self._primary_endpoint(), fallback)
        now = time.monotonic()
        with self._endpoint_lock:
            if self._internal_cooldown_endpoint != endpoints:
                self._internal_cooldown_endpoint = None
                self._internal_cooldown_until = 0.0
            if now >= self._internal_cooldown_until:
                self._internal_cooldown_endpoint = None
                self._internal_cooldown_until = 0.0
                return False
            return self._internal_cooldown_endpoint == endpoints

    def _mark_internal_endpoint_unavailable(self) -> None:
        fallback = self._fallback_endpoint()
        if fallback is None:
            return
        with self._endpoint_lock:
            self._internal_cooldown_endpoint = (self._primary_endpoint(), fallback)
            self._internal_cooldown_until = time.monotonic() + INTERNAL_ENDPOINT_COOLDOWN_SECONDS

    @staticmethod
    def _is_retryable_endpoint_error(exc: Exception) -> bool:
        """Only retry connectivity and transient server failures on the other endpoint."""
        if oss2 is None:
            return False
        exceptions = oss2.exceptions
        if isinstance(exc, exceptions.RequestError):
            return True
        if isinstance(exc, exceptions.ServerError):
            status = getattr(exc, "status", 0) or 0
            return status >= 500
        return False

    def _with_endpoint_fallback(self, operation: str, action):
        primary = self._require_bucket()
        fallback = self._fallback_bucket_or_none()
        if fallback is not None and self._internal_endpoint_is_cooling_down():
            try:
                return action(fallback)
            except Exception as exc:
                # While the internal endpoint is cooling down every call goes
                # straight to the fallback. Its transient failures must use the
                # same 503 mapping as failures on the primary path.
                if self._is_retryable_endpoint_error(exc):
                    raise StorageUnavailableError(STORAGE_UNAVAILABLE_MESSAGE) from exc
                raise
        try:
            return action(primary)
        except Exception as exc:
            if not self._is_retryable_endpoint_error(exc):
                raise
            if fallback is None:
                raise StorageUnavailableError(STORAGE_UNAVAILABLE_MESSAGE) from exc
            self._mark_internal_endpoint_unavailable()
            logger.warning(
                "OSS internal endpoint failed; retrying %s through external endpoint",
                operation,
                exc_info=False,
            )
            try:
                return action(fallback)
            except Exception as fallback_exc:
                if self._is_retryable_endpoint_error(fallback_exc):
                    raise StorageUnavailableError(STORAGE_UNAVAILABLE_MESSAGE) from fallback_exc
                raise

    @staticmethod
    def _auth():
        """Build static-key or ECS RAM-role credentials without logging secrets."""
        if settings.oss_access_key_id or settings.oss_access_key_secret:
            if not settings.oss_access_key_id or not settings.oss_access_key_secret:
                raise StorageConfigurationError("OSS AccessKey ID 和 Secret 必须同时配置")
            return oss2.Auth(settings.oss_access_key_id, settings.oss_access_key_secret)
        role_name = os.getenv("ALIBABA_CLOUD_RAM_ROLE_NAME", "").strip()
        if role_name:
            try:
                from oss2.credentials import EcsRamRoleCredentialsProvider

                metadata_base = os.getenv(
                    "ALIBABA_CLOUD_ECS_METADATA_URL",
                    "http://100.100.100.200/latest/meta-data/ram/security-credentials",
                ).rstrip("/")
                provider = EcsRamRoleCredentialsProvider(f"{metadata_base}/{role_name}")
                return oss2.ProviderAuth(provider)
            except Exception as exc:
                raise StorageConfigurationError("无法初始化 ECS RAM Role OSS 凭证") from exc
        raise StorageConfigurationError(
            "OSS 未配置凭证，请设置 ALIBABA_CLOUD_ACCESS_KEY_ID/"
            "ALIBABA_CLOUD_ACCESS_KEY_SECRET，或设置 ALIBABA_CLOUD_RAM_ROLE_NAME"
        )

    def _public(self):
        bucket = self._require_bucket()
        endpoint = settings.oss_public_endpoint or settings.oss_endpoint
        internal = settings.oss_internal_endpoint or settings.oss_endpoint
        if self._normalise_endpoint(endpoint) == self._normalise_endpoint(internal):
            return bucket
        if self._public_bucket is None:
            self._public_bucket = self._build_bucket(self._normalise_endpoint(endpoint))
        return self._public_bucket

    def worker_upload_mode(self) -> str:
        """Return the configured PUT endpoint mode used by render nodes."""
        mode = (settings.oss_worker_endpoint or DEFAULT_WORKER_UPLOAD_MODE).strip().lower()
        return mode if mode in WORKER_UPLOAD_MODES else DEFAULT_WORKER_UPLOAD_MODE

    def _worker_bucket(self):
        """Bucket handle used to sign the PUT URL a render node executes.

        Signing is local computation, so the main application may run outside
        Alibaba Cloud; only the node holding the URL has to reach the chosen
        endpoint.  A node in the bucket's region uploads roughly 40x faster on
        the internal endpoint because the public path is outbound-limited.
        """
        if self.worker_upload_mode() != "internal":
            return self._public()
        endpoint = self._normalise_endpoint(settings.oss_internal_endpoint or settings.oss_endpoint)
        if not endpoint:
            raise StorageConfigurationError("oss.worker_endpoint=internal 需要配置 OSS 内网 Endpoint")
        if not _is_internal_endpoint(endpoint):
            logger.warning(
                "oss.internal_endpoint does not look like an Alibaba Cloud internal host; "
                "render nodes will use %s for PNG uploads", endpoint,
            )
        if self._worker_upload_bucket is None:
            self._worker_upload_bucket = self._build_bucket(endpoint)
        return self._worker_upload_bucket

    @staticmethod
    def _normalise_prefix(value: str) -> str:
        """Normalise a configured Bucket directory without allowing dot segments."""
        value = (value or "").replace("\\", "/")
        parts = [part.strip() for part in value.strip("/").split("/") if part.strip()]
        if any(part in {".", ".."} for part in parts):
            raise ValueError("OSS Bucket 内目录不能包含 . 或 .. 路径段")
        return "/".join(parts)

    def key(self, category: str, suffix: str = "") -> str:
        # `oss.prefix` is the configurable directory inside the Bucket.  Keep
        # the category below it so PPT/PNG objects remain easy to manage.
        prefix = self._normalise_prefix(settings.oss_prefix)
        category = self._normalise_prefix(category)
        parts = [part for part in (prefix, category, uuid.uuid4().hex) if part]
        return "/".join(parts) + suffix

    @staticmethod
    def _multipart_part_size(total_size: int) -> int:
        # OSS allows at most 10,000 parts. Keep the configured part size for
        # normal objects and only widen it for unusually large ones.
        part_size = OSS_MULTIPART_PART_SIZE_BYTES
        minimum = (max(0, int(total_size)) + 9_999) // 10_000
        return max(part_size, minimum)

    def _upload_file_to_bucket(self, bucket, source: Path, key: str, headers: dict) -> object:
        """Upload a local file, switching to multipart/resumable above the threshold."""
        size = source.stat().st_size
        if size >= OSS_MULTIPART_THRESHOLD_BYTES and hasattr(oss2, "resumable_upload"):
            return oss2.resumable_upload(
                bucket,
                key,
                str(source),
                headers=headers,
                multipart_threshold=OSS_MULTIPART_THRESHOLD_BYTES,
                part_size=self._multipart_part_size(size),
                num_threads=_oss_multipart_threads(),
                store=_oss_resumable_store(),
            )
        return bucket.put_object_from_file(key, str(source), headers=headers)

    def _upload_fileobj_multipart(
        self, bucket, source: BinaryIO, key: str, headers: dict, size: int,
    ) -> object:
        """Bounded-memory multipart upload for one seekable stream."""
        upload_id = bucket.init_multipart_upload(key, headers=headers).upload_id
        parts = []
        part_size = self._multipart_part_size(size)
        try:
            part_number = 1
            remaining = size
            while remaining > 0:
                chunk = source.read(min(part_size, remaining))
                if not chunk:
                    raise OSError("OSS multipart source ended before its declared length")
                result = bucket.upload_part(key, upload_id, part_number, chunk)
                parts.append(oss2.models.PartInfo(
                    part_number, result.etag, size=len(chunk),
                    part_crc=getattr(result, "crc", None),
                ))
                part_number += 1
                remaining -= len(chunk)
            return bucket.complete_multipart_upload(key, upload_id, parts)
        except Exception:
            try:
                bucket.abort_multipart_upload(key, upload_id)
            except Exception:
                logger.debug("Aborting incomplete OSS multipart upload failed", exc_info=True)
            raise

    def upload_file(self, source: Path, key: str, *, content_type: str | None = None) -> str:
        headers = {"Content-Type": content_type or _content_type(source)}
        self._with_endpoint_fallback(
            "file upload",
            lambda bucket: self._upload_file_to_bucket(bucket, source, key, headers),
        )
        return oss_ref(key)

    def upload_fileobj(self, source: BinaryIO, key: str, *, content_type: str | None = None) -> str:
        """Upload an already-open file object without making a durable local copy.

        Seekable streams above the multipart threshold use a bounded-memory
        multipart upload. Non-seekable streams keep the streaming PutObject
        path because their size is not known in advance.
        """
        headers = {"Content-Type": content_type or "application/octet-stream"}
        try:
            initial_position = source.tell()
            source.seek(0, 2)
            total_size = source.tell()
            source.seek(initial_position)
        except (AttributeError, OSError):
            initial_position = None
            total_size = None
        remaining = (
            max(0, total_size - initial_position)
            if initial_position is not None and total_size is not None
            else None
        )

        def upload(bucket):
            if initial_position is not None:
                source.seek(initial_position)
            if remaining is not None and remaining >= OSS_MULTIPART_THRESHOLD_BYTES:
                return self._upload_fileobj_multipart(bucket, source, key, headers, remaining)
            return bucket.put_object(key, source, headers=headers)

        self._with_endpoint_fallback("stream upload", upload)
        return oss_ref(key)

    def upload_bytes(self, content: bytes, key: str, *, content_type: str = "application/octet-stream") -> str:
        self._with_endpoint_fallback(
            "byte upload",
            lambda bucket: bucket.put_object(key, content, headers={"Content-Type": content_type}),
        )
        return oss_ref(key)

    def read_bytes(self, ref: str, *, process: str | None = None) -> bytes:
        """Read an object (optionally through OSS image processing) without a temp file."""
        key = oss_key(ref)

        def read(bucket):
            result = bucket.get_object(key, process=process) if process else bucket.get_object(key)
            return result.read()

        return self._with_endpoint_fallback("object read", read)

    def download_file(self, ref: str, destination: Path) -> Path:
        destination.parent.mkdir(parents=True, exist_ok=True)
        key = oss_key(ref)

        def download(bucket):
            destination.unlink(missing_ok=True)
            return bucket.get_object_to_file(key, str(destination))

        self._with_endpoint_fallback("file download", download)
        return destination

    def list_objects(self, prefix: str) -> list[dict[str, object]]:
        """List objects under a key prefix (used by backup retention)."""
        def list_(bucket):
            return [
                {
                    "key": obj.key,
                    "size": int(getattr(obj, "size", 0) or 0),
                    "last_modified": int(getattr(obj, "last_modified", 0) or 0),
                }
                for obj in oss2.ObjectIterator(bucket, prefix=prefix)
            ]

        return self._with_endpoint_fallback("object list", list_)

    def delete(self, ref: str | None) -> None:
        if not ref or not is_oss_ref(ref):
            return
        key = oss_key(ref)
        self._with_endpoint_fallback("object deletion", lambda bucket: bucket.delete_object(key))

    def signed_url(
        self, ref: str, *, process: str | None = None, filename: str | None = None,
        download: bool = False, worker: bool = False,
    ) -> str:
        """Sign a GET URL.

        Browser-facing callers must keep ``worker=False`` so the URL uses the
        public endpoint. Render workers in the same region can pass
        ``worker=True`` to reuse ``_worker_bucket`` (and therefore the
        configured internal endpoint) for full-source downloads.
        """
        bucket = self._worker_bucket() if worker else self._public()
        params = {"x-oss-process": process} if process else {}
        if filename:
            disposition = "attachment" if download else "inline"
            params["response-content-disposition"] = f'{disposition}; filename="{filename}"'
        return bucket.sign_url(
            "GET",
            oss_key(ref),
            max(60, int(settings.oss_url_expire_seconds)),
            params=params,
            slash_safe=True,
        )

    def signed_put_url(
        self, ref: str, *, expires_seconds: int | None = None,
        content_type: str = "application/octet-stream",
    ) -> str:
        """Return a short-lived PUT URL for a preselected object key.

        The Windows worker receives only this capability URL. It never gets
        the OSS AccessKey and cannot choose a different bucket/object key.
        """
        bucket = self._worker_bucket()
        return bucket.sign_url(
            "PUT",
            oss_key(ref),
            max(60, int(expires_seconds or settings.oss_url_expire_seconds)),
            headers={"Content-Type": content_type},
            slash_safe=True,
        )

    def materialize(self, ref: str, suffix: str = "") -> Path:
        """Download an OSS object to a disposable temp file for server-side work."""
        suffix = suffix or Path(oss_key(ref)).suffix
        fd, name = tempfile.mkstemp(prefix="slide-flow-oss-", suffix=suffix)
        os.close(fd)
        target = Path(name)
        try:
            self.download_file(ref, target)
        except Exception:
            target.unlink(missing_ok=True)
            raise
        return target


storage = OSSStorage()


def asset_url(ref: str | None, *, process: str | None = None, filename: str | None = None) -> str | None:
    if not ref:
        return None
    if is_oss_ref(ref):
        return storage.signed_url(ref, process=process, filename=filename)
    return None
