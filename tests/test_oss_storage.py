from __future__ import annotations

import asyncio
import io
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import oss2
from PIL import Image
from fastapi import UploadFile

from app.config import settings
from app.core.oss import OSSStorage, StorageConfigurationError, StorageUnavailableError, _is_internal_endpoint, oss_key, oss_ref, public_asset_origin
from app.middleware.http import SecurityHeadersMiddleware
from app.services import files
from app.core import storage as upload_storage


class _SignedBucket:
    def __init__(self):
        self.calls = []

    def sign_url(self, method, key, expires, **kwargs):
        self.calls.append((method, key, expires, kwargs))
        return "https://cdn.example.test/signed"


class _EndpointBucket:
    def __init__(self, *, error=None):
        self.error = error
        self.calls = []

    def put_object(self, key, source, **kwargs):
        content = source.read() if hasattr(source, "read") else source
        self.calls.append(("put_object", key, content))
        if self.error:
            raise self.error

    def put_object_from_file(self, key, source, **kwargs):
        self.calls.append(("put_object_from_file", key, source))
        if self.error:
            raise self.error

    def get_object_to_file(self, key, destination):
        self.calls.append(("get_object_to_file", key, destination))
        Path(destination).write_bytes(b"downloaded")
        if self.error:
            raise self.error

    def delete_object(self, key):
        self.calls.append(("delete_object", key))
        if self.error:
            raise self.error

    def get_bucket_info(self):
        self.calls.append(("get_bucket_info",))
        if self.error:
            raise self.error
        return object()

    def init_multipart_upload(self, key, headers=None, params=None):
        self.calls.append(("init_multipart_upload", key))
        if self.error:
            raise self.error
        return SimpleNamespace(upload_id="upload-1")

    def upload_part(self, key, upload_id, part_number, data, **kwargs):
        self.calls.append(("upload_part", key, part_number, bytes(data)))
        if self.error:
            raise self.error
        return SimpleNamespace(etag=f"etag-{part_number}", crc=None)

    def complete_multipart_upload(self, key, upload_id, parts, **kwargs):
        self.calls.append(("complete_multipart_upload", key, upload_id, [
            (part.part_number, part.etag, part.size) for part in parts
        ]))
        if self.error:
            raise self.error
        return SimpleNamespace()

    def abort_multipart_upload(self, key, upload_id, **kwargs):
        self.calls.append(("abort_multipart_upload", key, upload_id))


class OSSStorageTests(unittest.TestCase):
    def test_health_status_reports_local_storage_without_network(self):
        storage = OSSStorage()
        with (
            patch.object(settings, "storage_backend", "local"),
            patch.object(storage, "_require_bucket") as require_bucket,
        ):
            result = storage.health_status()

        self.assertEqual(result["status"], "disabled")
        self.assertEqual(result["message"], "当前使用本地存储")
        self.assertIsNone(result["endpoint_type"])
        require_bucket.assert_not_called()

    def test_health_status_does_not_reuse_oss_result_after_switching_to_local(self):
        storage = OSSStorage()
        storage._health_cache = {"status": "connected", "message": "OSS 连接正常", "checked_at": 1.0}
        storage._health_checked_monotonic = 0.0
        with patch.object(settings, "storage_backend", "local"):
            result = storage.health_status()

        self.assertEqual(result["status"], "disabled")

    def test_health_status_does_not_reuse_local_result_after_switching_to_oss(self):
        storage = OSSStorage()
        with patch.object(settings, "storage_backend", "local"):
            self.assertEqual(storage.health_status()["status"], "disabled")

        bucket = _EndpointBucket()
        with (
            patch.object(settings, "storage_backend", "oss"),
            patch.object(storage, "ensure_configured"),
            patch.object(storage, "_require_bucket", return_value=bucket),
        ):
            result = storage.health_status()

        self.assertEqual(result["status"], "connected")

    def test_health_status_reports_configuration_errors(self):
        storage = OSSStorage()
        with (
            patch.object(settings, "storage_backend", "oss"),
            patch.object(settings, "oss_endpoint", ""),
            patch.object(settings, "oss_bucket", ""),
        ):
            result = storage.health_status()

        self.assertEqual(result["status"], "misconfigured")
        self.assertIn("oss.endpoint", result["message"])

    def test_health_status_uses_endpoint_fallback_and_short_cache(self):
        primary = _EndpointBucket(error=oss2.exceptions.RequestError(ConnectionError("offline")))
        fallback = _EndpointBucket()
        storage = OSSStorage()
        with (
            patch.object(settings, "storage_backend", "oss"),
            patch.object(storage, "ensure_configured"),
            patch.object(storage, "_require_bucket", return_value=primary),
            patch.object(storage, "_fallback_bucket_or_none", return_value=fallback),
        ):
            first = storage.health_status()
            second = storage.health_status()

        self.assertEqual(first["status"], "connected")
        self.assertEqual(first["endpoint_type"], "external")
        self.assertEqual(second, first)
        self.assertEqual(primary.calls, [("get_bucket_info",)])
        self.assertEqual(fallback.calls, [("get_bucket_info",)])

    def test_health_status_hides_connection_exception_details(self):
        bucket = _EndpointBucket(error=RuntimeError("secret endpoint details"))
        storage = OSSStorage()
        with (
            patch.object(settings, "storage_backend", "oss"),
            patch.object(storage, "ensure_configured"),
            patch.object(storage, "_require_bucket", return_value=bucket),
        ):
            result = storage.health_status()

        self.assertEqual(result["status"], "disconnected")
        self.assertIsNone(result["endpoint_type"])
        self.assertNotIn("secret endpoint details", result["message"])

    def test_health_status_reports_internal_endpoint_when_primary_succeeds(self):
        storage = OSSStorage()
        bucket = _EndpointBucket()
        with (
            patch.object(settings, "storage_backend", "oss"),
            patch.object(settings, "oss_internal_endpoint", "https://oss-cn-beijing-internal.aliyuncs.com"),
            patch.object(storage, "ensure_configured"),
            patch.object(storage, "_require_bucket", return_value=bucket),
        ):
            result = storage.health_status()

        self.assertEqual(result["status"], "connected")
        self.assertEqual(result["endpoint_type"], "internal")
        self.assertIn("内网", result["message"])

    def test_unconfigured_oss_fails_with_actionable_configuration_error(self):
        storage = OSSStorage()
        with (
            patch.object(settings, "storage_backend", "oss"),
            patch.object(settings, "oss_endpoint", ""),
            patch.object(settings, "oss_bucket", ""),
        ):
            with self.assertRaisesRegex(StorageConfigurationError, "oss.endpoint.*oss.bucket"):
                storage.ensure_configured()

    def test_reference_round_trip_and_bucket_validation(self):
        with patch.object(settings, "oss_bucket", "slides"):
            ref = oss_ref("resources/png/example.png")
            self.assertEqual(ref, "oss://slides/resources/png/example.png")
            self.assertEqual(oss_key(ref), "resources/png/example.png")
            with self.assertRaises(ValueError):
                oss_key("oss://another/resources/png/example.png")

    def test_internal_endpoint_recognizes_complete_oss_hostnames(self):
        for endpoint in (
            "https://oss-cn-beijing-internal.aliyuncs.com",
            "oss-cn-hangzhou-internal.aliyuncs.com",
            "http://oss-ap-southeast-1-internal.aliyuncs.com:80/",
            "https://slides.oss-cn-beijing-internal.aliyuncs.com",
            "https://SLIDES.OSS-CN-BEIJING-INTERNAL.ALIYUNCS.COM:443/",
            "https://oss-cn-beijing-internal.aliyuncs.com./",
            "slides.oss-cn-beijing-internal.aliyuncs.com.:443",
        ):
            with self.subTest(endpoint=endpoint):
                self.assertTrue(_is_internal_endpoint(endpoint))

    def test_internal_endpoint_does_not_match_similar_or_embedded_hostnames(self):
        for endpoint in (
            "",
            "https://oss-cn-beijing.aliyuncs.com",
            "https://cdn.example.com",
            "https://other-service-internal.aliyuncs.com",
            "https://not-oss-cn-beijing-internal.aliyuncs.com",
            "https://nested.slides.oss-cn-beijing-internal.aliyuncs.com",
            "https://-slides.oss-cn-beijing-internal.aliyuncs.com",
            "https://slides_test.oss-cn-beijing-internal.aliyuncs.com",
            "https://oss--internal.aliyuncs.com",
            "https://oss-cn-beijing-internal.aliyuncs.com..",
            "https://oss-cn-beijing-internal.aliyuncs.com.example.com",
            "https://oss-cn-beijing-internal.aliyuncs.com@cdn.example.com",
            "https://cdn.example.com/oss-cn-beijing-internal.aliyuncs.com",
            "https://cdn.example.com/?host=oss-cn-beijing-internal.aliyuncs.com",
        ):
            with self.subTest(endpoint=endpoint):
                self.assertFalse(_is_internal_endpoint(endpoint))

    def test_configuration_rejects_internal_hostname_with_dns_root_dot(self):
        for setting in ("oss_endpoint", "oss_public_endpoint"):
            with (
                self.subTest(setting=setting),
                patch.object(settings, "storage_backend", "oss"),
                patch.object(settings, "oss_endpoint", "https://oss-cn-beijing.aliyuncs.com"),
                patch.object(settings, "oss_internal_endpoint", ""),
                patch.object(settings, "oss_public_endpoint", ""),
                patch.object(settings, "oss_bucket", "slides"),
                patch.object(settings, "oss_access_key_id", "test-key"),
                patch.object(settings, "oss_access_key_secret", "test-secret"),
                patch.object(settings, setting, "https://slides.oss-cn-beijing-internal.aliyuncs.com.:443/"),
            ):
                error = OSSStorage().configuration_error()
                self.assertIsNotNone(error)
                self.assertIn("内网", error)

    def test_configuration_rejects_internal_endpoint_for_browser_urls(self):
        storage = OSSStorage()
        internal = "https://oss-cn-beijing-internal.aliyuncs.com"
        with (
            patch.object(settings, "storage_backend", "oss"),
            patch.object(settings, "oss_endpoint", "https://oss-cn-beijing.aliyuncs.com"),
            patch.object(settings, "oss_internal_endpoint", internal),
            patch.object(settings, "oss_public_endpoint", internal),
            patch.object(settings, "oss_bucket", "slides"),
        ):
            self.assertIn("public_endpoint", storage.configuration_error())

    def test_configuration_rejects_missing_external_fallback_when_internal_is_set(self):
        storage = OSSStorage()
        internal = "https://oss-cn-beijing-internal.aliyuncs.com"
        with (
            patch.object(settings, "storage_backend", "oss"),
            patch.object(settings, "oss_endpoint", internal),
            patch.object(settings, "oss_internal_endpoint", internal),
            patch.object(settings, "oss_public_endpoint", ""),
            patch.object(settings, "oss_bucket", "slides"),
        ):
            self.assertIn("外网回退地址", storage.configuration_error())

    def test_configuration_rejects_bucket_hosted_internal_endpoint_for_browser_urls(self):
        storage = OSSStorage()
        with (
            patch.object(settings, "storage_backend", "oss"),
            patch.object(settings, "oss_endpoint", "https://oss-cn-beijing.aliyuncs.com"),
            patch.object(settings, "oss_internal_endpoint", "https://oss-cn-beijing-internal.aliyuncs.com"),
            patch.object(settings, "oss_public_endpoint", "https://slides.oss-cn-beijing-internal.aliyuncs.com"),
            patch.object(settings, "oss_bucket", "slides"),
        ):
            self.assertIn("public_endpoint", storage.configuration_error())

    def test_signed_thumbnail_url_contains_oss_process(self):
        bucket = _SignedBucket()
        storage = OSSStorage()
        storage._public_bucket = bucket
        with (
            patch.object(storage, "_public", return_value=bucket),
            patch.object(settings, "oss_bucket", "slides"),
            patch.object(settings, "oss_url_expire_seconds", 900),
        ):
            result = storage.signed_url(
                "oss://slides/resources/png/example.png",
                process="image/resize,m_lfit,w_640,h_360/quality,q_74/format,jpg",
            )
        self.assertEqual(result, "https://cdn.example.test/signed")
        _, key, expires, kwargs = bucket.calls[0]
        self.assertEqual(key, "resources/png/example.png")
        self.assertEqual(expires, 900)
        self.assertEqual(
            kwargs["params"]["x-oss-process"],
            "image/resize,m_lfit,w_640,h_360/quality,q_74/format,jpg",
        )

    def test_signed_put_url_binds_png_content_type(self):
        bucket = _SignedBucket()
        storage = OSSStorage()
        with (
            patch.object(settings, "oss_worker_endpoint", "public"),
            patch.object(storage, "_public", return_value=bucket),
            patch.object(settings, "oss_bucket", "slides"),
            patch.object(settings, "oss_url_expire_seconds", 900),
        ):
            storage.signed_put_url(
                "oss://slides/_render_tasks/task/output/0000.png",
                content_type="image/png",
            )
        method, key, expires, kwargs = bucket.calls[0]
        self.assertEqual((method, key, expires), ("PUT", "_render_tasks/task/output/0000.png", 900))
        self.assertEqual(kwargs["headers"], {"Content-Type": "image/png"})

    def test_signed_put_url_uses_internal_endpoint_for_worker_uploads(self):
        internal_url = "https://oss-cn-beijing-internal.aliyuncs.com"
        bucket = _SignedBucket()
        storage = OSSStorage()
        built = []
        with (
            patch.object(settings, "oss_worker_endpoint", "internal"),
            patch.object(settings, "oss_internal_endpoint", internal_url),
            patch.object(settings, "oss_endpoint", "https://oss-cn-beijing.aliyuncs.com"),
            patch.object(settings, "oss_bucket", "slides"),
            patch.object(settings, "oss_url_expire_seconds", 900),
            patch.object(
                storage, "_build_bucket",
                side_effect=lambda endpoint: (built.append(endpoint), bucket)[1],
            ),
            patch.object(storage, "_public", side_effect=AssertionError("public endpoint must not be used")),
        ):
            storage.signed_put_url("oss://slides/_render_tasks/task/output/0000.png",
                                   content_type="image/png")
            storage.signed_put_url("oss://slides/_render_tasks/task/output/0001.png",
                                   content_type="image/png")
        self.assertEqual(built, [internal_url])
        self.assertEqual(len(bucket.calls), 2)

    def test_signed_put_url_keeps_public_endpoint_by_default(self):
        bucket = _SignedBucket()
        storage = OSSStorage()
        with (
            patch.object(settings, "oss_worker_endpoint", "public"),
            patch.object(storage, "_public", return_value=bucket),
            patch.object(settings, "oss_bucket", "slides"),
        ):
            storage.signed_put_url("oss://slides/_render_tasks/task/output/0000.png")
        self.assertEqual(len(bucket.calls), 1)

    def test_configuration_rejects_unknown_worker_upload_endpoint(self):
        storage = OSSStorage()
        with (
            patch.object(settings, "storage_backend", "oss"),
            patch.object(settings, "oss_endpoint", "https://oss-cn-beijing.aliyuncs.com"),
            patch.object(settings, "oss_internal_endpoint", "https://oss-cn-beijing-internal.aliyuncs.com"),
            patch.object(settings, "oss_public_endpoint", ""),
            patch.object(settings, "oss_bucket", "slides"),
            patch.object(settings, "oss_access_key_id", "test-key"),
            patch.object(settings, "oss_access_key_secret", "test-secret"),
            patch.object(settings, "oss_worker_endpoint", "external"),
        ):
            self.assertIn("oss.worker_endpoint", storage.configuration_error())

    def test_configuration_requires_internal_endpoint_for_worker_uploads(self):
        storage = OSSStorage()
        with (
            patch.object(settings, "storage_backend", "oss"),
            patch.object(settings, "oss_endpoint", "https://oss-cn-beijing.aliyuncs.com"),
            patch.object(settings, "oss_internal_endpoint", ""),
            patch.object(settings, "oss_public_endpoint", ""),
            patch.object(settings, "oss_bucket", "slides"),
            patch.object(settings, "oss_access_key_id", "test-key"),
            patch.object(settings, "oss_access_key_secret", "test-secret"),
            patch.object(settings, "oss_worker_endpoint", "internal"),
        ):
            self.assertIn("oss.internal_endpoint", storage.configuration_error())

    def test_key_uses_configured_bucket_directory(self):
        storage = OSSStorage()
        with patch.object(settings, "oss_prefix", "prod/slide-flow"):
            key = storage.key("resources/png", ".png")
        self.assertRegex(key, r"^prod/slide-flow/resources/png/[0-9a-f]{32}\.png$")

    def test_key_rejects_dot_segments_in_bucket_directory(self):
        storage = OSSStorage()
        with patch.object(settings, "oss_prefix", "prod/../private"):
            with self.assertRaises(ValueError):
                storage.key("resources/png", ".png")

    def test_public_origin_uses_bucket_host_or_custom_domain(self):
        with (
            patch.object(settings, "oss_bucket", "slides"),
            patch.object(settings, "oss_endpoint", "https://oss-cn-hangzhou.aliyuncs.com"),
            patch.object(settings, "oss_public_endpoint", ""),
        ):
            self.assertEqual(public_asset_origin(), "https://slides.oss-cn-hangzhou.aliyuncs.com")
        with patch.object(settings, "oss_public_endpoint", "https://cdn.example.com"):
            self.assertEqual(public_asset_origin(), "https://cdn.example.com")

    def test_security_policy_allows_direct_oss_images_and_downloads(self):
        with (
            patch.object(settings, "storage_backend", "oss"),
            patch.object(settings, "oss_bucket", "slides"),
            patch.object(settings, "oss_endpoint", "https://oss-cn-hangzhou.aliyuncs.com"),
            patch.object(settings, "oss_public_endpoint", ""),
        ):
            middleware = SecurityHeadersMiddleware(lambda *_args: None)
        policy = middleware._content_security_policy.decode("ascii")
        origin = "https://slides.oss-cn-hangzhou.aliyuncs.com"
        self.assertIn(f"img-src 'self' data: blob: {origin}", policy)
        self.assertIn(f"connect-src 'self' ws: wss: {origin}", policy)

    def test_hd_image_is_one_png_with_4k_edge_limit(self):
        with tempfile.TemporaryDirectory() as temp_name:
            source = Path(temp_name) / "preview.jpg"
            Image.new("RGB", (5000, 2500), (10, 20, 30)).save(source, "JPEG")
            with (
                patch.object(files.settings, "image_hd_max_resolution", 3840),
                patch.object(files.settings, "image_hd_dpi", 288),
            ):
                result = files._compress_hd_image(source)
            self.assertEqual(result.suffix, ".png")
            self.assertFalse(source.exists())
            with Image.open(result) as image:
                self.assertEqual(image.size, (3840, 1920))

    def test_materialization_scope_removes_downloaded_oss_file(self):
        with tempfile.TemporaryDirectory() as temp_name:
            target = Path(temp_name) / "asset.pptx"

            def materialize(_ref):
                target.write_bytes(b"pptx")
                return target

            with (
                patch.object(files.oss_storage, "materialize", side_effect=materialize),
                files.materialization_scope(),
            ):
                self.assertEqual(
                    files._resource_file_abs("oss://slides/resources/ppt/asset.pptx"),
                    target,
                )
                self.assertTrue(target.exists())
            self.assertFalse(target.exists())

    def test_materialization_preserves_retryable_storage_failures(self):
        from app.core.oss import StorageConfigurationError, StorageUnavailableError
        for error_type in (StorageConfigurationError, StorageUnavailableError):
            with self.subTest(error=error_type.__name__), \
                 patch.object(files.oss_storage, 'materialize', side_effect=error_type('storage unavailable')), \
                 self.assertRaises(error_type):
                files._resource_file_abs('oss://slides/resources/ppt/asset.pptx')

    def test_stage_upload_stays_local_without_oss_round_trip(self):
        with tempfile.TemporaryDirectory() as temp_name:
            upload = UploadFile(filename="source.pptx", file=io.BytesIO(b"ppt-bytes"))
            with (
                patch.object(upload_storage.settings, "storage_backend", "oss"),
                patch("app.core.oss.storage.upload_fileobj") as upload_mock,
                patch("app.core.oss.storage.download_file") as download_mock,
                patch("app.core.oss.storage.delete") as delete_mock,
            ):
                target, size = asyncio.run(
                    upload_storage.stage_upload_via_oss(upload, Path(temp_name), "source_")
                )
            self.assertEqual(size, 9)
            self.assertEqual(target.read_bytes(), b"ppt-bytes")
            upload_mock.assert_not_called()
            download_mock.assert_not_called()
            delete_mock.assert_not_called()

    def test_stage_upload_keeps_total_limit_and_cleans_partial_files(self):
        from fastapi import HTTPException

        with tempfile.TemporaryDirectory() as temp_name:
            upload = UploadFile(filename="source.pptx", file=io.BytesIO(b"0123456789"))
            with self.assertRaises(HTTPException) as raised:
                asyncio.run(
                    upload_storage.stage_upload_via_oss(
                        upload, Path(temp_name), "source_",
                        total_bytes=0, total_limit=4,
                    )
                )
            self.assertEqual(raised.exception.status_code, 413)
            self.assertEqual(list(Path(temp_name).iterdir()), [])

    def test_stage_upload_cleans_up_when_streaming_limit_is_exceeded(self):
        from fastapi import HTTPException

        class ChangingUpload(UploadFile):
            size = None

        with tempfile.TemporaryDirectory() as temp_name:
            upload = ChangingUpload(filename="source.pptx", file=io.BytesIO(b"0123456789"))
            # Claim zero bytes up front so only the streaming check can reject it.
            upload.size = 0
            with self.assertRaises(HTTPException) as raised:
                asyncio.run(
                    upload_storage.stage_upload_via_oss(
                        upload, Path(temp_name), "source_", max_bytes=3,
                    )
                )
            self.assertEqual(raised.exception.status_code, 413)
            self.assertEqual(list(Path(temp_name).iterdir()), [])

    def test_network_upload_failure_retries_external_endpoint_and_rewinds_stream(self):
        internal = _EndpointBucket(error=oss2.exceptions.RequestError(ConnectionError("offline")))
        external = _EndpointBucket()
        storage = OSSStorage()
        storage._bucket = internal
        storage._fallback_bucket = external
        source = io.BytesIO(b"upload-bytes")
        with (
            patch.object(storage, "_require_bucket", return_value=internal),
            patch.object(settings, "oss_endpoint", "https://oss-cn-beijing.aliyuncs.com"),
            patch.object(settings, "oss_internal_endpoint", "https://oss-cn-beijing-internal.aliyuncs.com"),
            patch.object(settings, "oss_bucket", "slides"),
        ):
            self.assertEqual(
                storage.upload_fileobj(source, "resources/ppt/example.pptx"),
                "oss://slides/resources/ppt/example.pptx",
            )
        self.assertEqual(external.calls[0][2], b"upload-bytes")

    def test_permission_error_does_not_retry_external_endpoint(self):
        internal = _EndpointBucket(error=oss2.exceptions.AccessDenied(403, {}, "", {}))
        external = _EndpointBucket()
        storage = OSSStorage()
        storage._fallback_bucket = external
        with (
            patch.object(storage, "_require_bucket", return_value=internal),
            patch.object(settings, "oss_endpoint", "https://oss-cn-beijing.aliyuncs.com"),
            patch.object(settings, "oss_internal_endpoint", "https://oss-cn-beijing-internal.aliyuncs.com"),
            patch.object(settings, "oss_bucket", "slides"),
            self.assertRaises(oss2.exceptions.AccessDenied),
        ):
            storage.upload_bytes(b"data", "resources/ppt/example.pptx")
        self.assertEqual(external.calls, [])

    def test_network_download_failure_cleans_partial_file_before_external_retry(self):
        internal = _EndpointBucket(error=oss2.exceptions.RequestError(ConnectionError("offline")))
        external = _EndpointBucket()
        storage = OSSStorage()
        storage._fallback_bucket = external
        with tempfile.TemporaryDirectory() as temp_name:
            destination = Path(temp_name) / "asset.pptx"
            destination.write_bytes(b"stale")
            with (
                patch.object(storage, "_require_bucket", return_value=internal),
                patch.object(settings, "oss_endpoint", "https://oss-cn-beijing.aliyuncs.com"),
                patch.object(settings, "oss_internal_endpoint", "https://oss-cn-beijing-internal.aliyuncs.com"),
                patch.object(settings, "oss_bucket", "slides"),
            ):
                storage.download_file("oss://slides/resources/ppt/example.pptx", destination)
            self.assertEqual(destination.read_bytes(), b"downloaded")
            self.assertEqual(external.calls[0][0], "get_object_to_file")

    def test_save_upload_keeps_local_mode_without_oss_round_trip(self):
        with tempfile.TemporaryDirectory() as temp_name:
            upload = UploadFile(filename="font.ttf", file=io.BytesIO(b"font-bytes"))
            with patch.object(upload_storage.settings, "storage_backend", "oss"):
                target = asyncio.run(upload_storage.save_upload(upload, Path(temp_name), "font_"))
            self.assertEqual(target.read_bytes(), b"font-bytes")
            self.assertTrue(target.name.startswith("font_"))

    def test_save_upload_legacy_stage_flag_never_calls_oss(self):
        with tempfile.TemporaryDirectory() as temp_name:
            upload = UploadFile(filename="source.pptx", file=io.BytesIO(b"ppt-bytes"))
            with (
                patch.object(upload_storage.settings, "storage_backend", "oss"),
                patch("app.core.oss.storage.upload_fileobj") as upload_mock,
                patch("app.core.oss.storage.download_file") as download_mock,
            ):
                target = asyncio.run(upload_storage.save_upload(
                    upload, Path(temp_name), "source_", stage_oss=True,
                ))
            self.assertEqual(target.read_bytes(), b"ppt-bytes")
            upload_mock.assert_not_called()
            download_mock.assert_not_called()

    def test_large_upload_file_uses_resumable_multipart_upload(self):
        storage = OSSStorage()
        bucket = object()
        with tempfile.TemporaryDirectory() as temp_name:
            source = Path(temp_name) / "deck.pptx"
            source.write_bytes(b"0123456789")
            with (
                patch("app.core.oss.OSS_MULTIPART_THRESHOLD_BYTES", 4),
                patch("app.core.oss.OSS_MULTIPART_PART_SIZE_BYTES", 4),
                patch("app.core.oss._oss_multipart_threads", return_value=3),
                patch.object(oss2, "resumable_upload", return_value=object()) as resumable,
                patch.object(storage, "_require_bucket", return_value=bucket),
                patch.object(settings, "oss_endpoint", "https://oss-cn-beijing.aliyuncs.com"),
                patch.object(settings, "oss_internal_endpoint", ""),
                patch.object(settings, "oss_bucket", "slides"),
            ):
                ref = storage.upload_file(
                    source, "resources/ppt/deck.pptx", content_type="application/x-test",
                )
        self.assertEqual(ref, "oss://slides/resources/ppt/deck.pptx")
        resumable.assert_called_once()
        args, kwargs = resumable.call_args
        self.assertIs(args[0], bucket)
        self.assertEqual(args[1], "resources/ppt/deck.pptx")
        self.assertEqual(args[2], str(source))
        self.assertEqual(kwargs["headers"], {"Content-Type": "application/x-test"})
        self.assertEqual(kwargs["multipart_threshold"], 4)
        self.assertEqual(kwargs["part_size"], 4)
        self.assertEqual(kwargs["num_threads"], 3)

    def test_large_seekable_upload_fileobj_uses_bounded_multipart(self):
        storage = OSSStorage()
        bucket = _EndpointBucket()
        source = io.BytesIO(b"0123456789")
        with (
            patch("app.core.oss.OSS_MULTIPART_THRESHOLD_BYTES", 4),
            patch("app.core.oss.OSS_MULTIPART_PART_SIZE_BYTES", 4),
            patch.object(storage, "_require_bucket", return_value=bucket),
            patch.object(settings, "oss_endpoint", "https://oss-cn-beijing.aliyuncs.com"),
            patch.object(settings, "oss_internal_endpoint", ""),
            patch.object(settings, "oss_bucket", "slides"),
        ):
            ref = storage.upload_fileobj(source, "resources/ppt/deck.pptx")
        self.assertEqual(ref, "oss://slides/resources/ppt/deck.pptx")
        kinds = [call[0] for call in bucket.calls]
        self.assertEqual(kinds, [
            "init_multipart_upload", "upload_part", "upload_part", "upload_part",
            "complete_multipart_upload",
        ])
        parts = [call[3] for call in bucket.calls if call[0] == "upload_part"]
        self.assertEqual(parts, [b"0123", b"4567", b"89"])
        completed = bucket.calls[-1]
        self.assertEqual(completed[3], [
            (1, "etag-1", 4), (2, "etag-2", 4), (3, "etag-3", 2),
        ])

    def test_fallback_failure_during_internal_cooldown_maps_to_storage_unavailable(self):
        internal = _EndpointBucket(error=oss2.exceptions.RequestError(ConnectionError("offline")))
        external = _EndpointBucket(error=oss2.exceptions.RequestError(ConnectionError("offline-2")))
        storage = OSSStorage()
        storage._fallback_bucket = external
        with (
            patch.object(storage, "_require_bucket", return_value=internal),
            patch.object(settings, "oss_endpoint", "https://oss-cn-beijing.aliyuncs.com"),
            patch.object(settings, "oss_internal_endpoint", "https://oss-cn-beijing-internal.aliyuncs.com"),
            patch.object(settings, "oss_bucket", "slides"),
        ):
            with self.assertRaises(StorageUnavailableError):
                storage.upload_bytes(b"data", "resources/ppt/first.pptx")
            with self.assertRaises(StorageUnavailableError):
                storage.upload_bytes(b"data", "resources/ppt/second.pptx")
        self.assertEqual(sum(1 for call in internal.calls if call[0] == "put_object"), 1)
        self.assertEqual(sum(1 for call in external.calls if call[0] == "put_object"), 2)

    def test_bucket_uses_separate_connect_and_read_timeouts(self):
        storage = OSSStorage()
        with (
            patch.object(settings, "oss_access_key_id", "test-key"),
            patch.object(settings, "oss_access_key_secret", "test-secret"),
            patch.object(settings, "oss_bucket", "slides"),
            patch.object(settings, "oss_connect_timeout_seconds", 3),
            patch.dict(os.environ, {"SLIDE_FLOW_OSS_READ_TIMEOUT_SECONDS": "120"}),
        ):
            bucket = storage._build_bucket("https://oss-cn-beijing.aliyuncs.com")
        self.assertEqual(bucket.timeout, (3, 120))

    def test_signed_get_url_uses_worker_endpoint_only_when_requested(self):
        internal_url = "https://oss-cn-beijing-internal.aliyuncs.com"
        worker_bucket = _SignedBucket()
        public_bucket = _SignedBucket()
        storage = OSSStorage()
        built = []
        with (
            patch.object(settings, "oss_worker_endpoint", "internal"),
            patch.object(settings, "oss_internal_endpoint", internal_url),
            patch.object(settings, "oss_endpoint", "https://oss-cn-beijing.aliyuncs.com"),
            patch.object(settings, "oss_bucket", "slides"),
            patch.object(settings, "oss_url_expire_seconds", 900),
            patch.object(
                storage, "_build_bucket",
                side_effect=lambda endpoint: (built.append(endpoint), worker_bucket)[1],
            ),
            patch.object(storage, "_public", return_value=public_bucket),
        ):
            worker_url = storage.signed_url("oss://slides/source.pptx", worker=True)
            browser_url = storage.signed_url("oss://slides/preview.png")
        self.assertEqual(worker_url, "https://cdn.example.test/signed")
        self.assertEqual(browser_url, "https://cdn.example.test/signed")
        self.assertEqual(built, [internal_url])
        self.assertEqual(len(worker_bucket.calls), 1)
        self.assertEqual(worker_bucket.calls[0][0], "GET")
        self.assertEqual(len(public_bucket.calls), 1)


if __name__ == "__main__":
    unittest.main()
