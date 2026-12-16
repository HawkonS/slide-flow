from __future__ import annotations

import io
import json
import sqlite3
import tempfile
import unittest
import uuid
import zipfile
from pathlib import Path
from unittest.mock import patch
from urllib.parse import unquote

from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from app.config import settings
from app.core import ppt
from app.core.ppt_modules.merge import PptxMergeLimitError
from app.core.permissions import require_user
from app.db import init_db, now_iso
from app.routers.dependencies import db_read_dep
from app.routers.resources import files as resource_files
from app.routers.resources import queries as resource_queries
from app.routers.resources.files import router as resource_files_router
from app.services.downloads.embed_fonts import FontEmbeddingError

PPTX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation"


class ResourceBulkDownloadTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="slideflow-bulk-download-")
        self.root = Path(self.temporary.name)
        paths = {
            "root_dir": self.root,
            "data_dir": self.root / "data",
            "db_dir": self.root / "data" / "db",
            "assets_dir": self.root / "data" / "assets",
            "resources_dir": self.root / "data" / "assets" / "resources",
            "templates_dir": self.root / "data" / "assets" / "templates",
            "fonts_dir": self.root / "data" / "assets" / "fonts",
            "thumbs_dir": self.root / "data" / "assets" / "thumbs",
            "downloads_dir": self.root / "data" / "assets" / "downloads",
            "log_dir": self.root / "data" / "logs",
            "db_path": self.root / "data" / "db" / "slide_flow.db",
        }
        self.patchers = [patch.object(settings, name, value) for name, value in paths.items()]
        self.patchers.append(patch.object(settings, "storage_backend", "local"))
        for patcher in self.patchers:
            patcher.start()

        init_db()
        settings.resources_dir.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(settings.db_path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.owner = self.insert_user("bulk-owner")
        self.other = self.insert_user("bulk-other")
        self.current_user = self.owner

        app = FastAPI()
        app.include_router(resource_queries.router)
        app.include_router(resource_files_router)

        def override_user():
            return self.current_user

        def override_db():
            yield self.db

        app.dependency_overrides[require_user] = override_user
        app.dependency_overrides[db_read_dep] = override_db
        self.client = TestClient(app)

    def tearDown(self):
        self.client.close()
        self.db.close()
        for patcher in reversed(self.patchers):
            patcher.stop()
        self.temporary.cleanup()

    def insert_user(self, username: str) -> sqlite3.Row:
        timestamp = now_iso()
        user_id = int(
            self.db.execute(
                """
                INSERT INTO users (
                    name, username, username_key, password_hash, role, created_at, updated_at
                ) VALUES (?, ?, ?, 'not-used', 'user', ?, ?)
                """,
                (username, username, username, timestamp, timestamp),
            ).lastrowid
        )
        self.db.commit()
        row = self.db.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        assert row is not None
        return row

    def create_resource(
        self,
        name: str,
        *,
        owner: sqlite3.Row | None = None,
        management_scope: str = "private",
        ppt_content: bytes = b"pptx-content",
        png_size: tuple[int, int] | None = None,
        version_no: int = 1,
        current_version: int | None = None,
        font_names: list[str] | None = None,
        missing_fonts: list[str] | None = None,
    ) -> int:
        owner = owner or self.owner
        timestamp = now_iso()
        resource_id = int(
            self.db.execute(
                """
                INSERT INTO resources (
                    detail_token, name, owner_id, subject, tags, status,
                    visibility_scope, management_scope, secrecy_level,
                    current_version, updated_by, created_at, updated_at
                ) VALUES (?, ?, ?, '测试', '', 'active',
                          'private', ?, 'public', ?, ?, ?, ?)
                """,
                (
                    uuid.uuid4().hex,
                    name,
                    int(owner["id"]),
                    management_scope,
                    current_version or version_no,
                    int(owner["id"]),
                    timestamp,
                    timestamp,
                ),
            ).lastrowid
        )
        self.add_version(
            resource_id,
            version_no=version_no,
            ppt_content=ppt_content,
            png_size=png_size,
            font_names=font_names,
            missing_fonts=missing_fonts,
        )
        self.db.commit()
        return resource_id

    def add_version(
        self,
        resource_id: int,
        *,
        version_no: int,
        ppt_content: bytes = b"pptx-content",
        png_size: tuple[int, int] | None = None,
        font_names: list[str] | None = None,
        missing_fonts: list[str] | None = None,
    ) -> sqlite3.Row:
        token = uuid.uuid4().hex
        ppt_path = settings.resources_dir / f"ppt-{token}.pptx"
        ppt_path.write_bytes(ppt_content)
        png_ref = None
        if png_size is not None:
            png_path = settings.resources_dir / f"preview-{token}.png"
            Image.new("RGB", png_size, "#204060").save(png_path)
            png_ref = str(png_path)
        timestamp = now_iso()
        version_id = int(
            self.db.execute(
                """
                INSERT INTO resource_versions (
                    resource_id, version_no, ppt_path, png_path,
                    font_names, missing_fonts, created_by, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    resource_id,
                    version_no,
                    str(ppt_path),
                    png_ref,
                    json.dumps(font_names or [], ensure_ascii=False),
                    json.dumps(missing_fonts or [], ensure_ascii=False),
                    int(self.owner["id"]),
                    timestamp,
                ),
            ).lastrowid
        )
        self.db.commit()
        row = self.db.execute("SELECT * FROM resource_versions WHERE id = ?", (version_id,)).fetchone()
        assert row is not None
        return row

    def set_current_version(self, resource_id: int, version_no: int) -> None:
        self.db.execute("UPDATE resources SET current_version = ? WHERE id = ?", (version_no, resource_id))
        self.db.commit()

    def make_pptx(self, color: str) -> bytes:
        """使用现有构建器生成真实的可合并单页 PPTX。"""
        image_path = self.root / f"source-{uuid.uuid4().hex}.png"
        Image.new("RGB", (320, 180), color).save(image_path)
        output = self.root / f"source-{uuid.uuid4().hex}.pptx"
        ppt.build_image_pptx([image_path], output)
        return output.read_bytes()

    def bulk_download(self, payload: dict):
        return self.client.post("/api/resources/bulk-download", json=payload)

    def assert_downloads_clean(self) -> None:
        self.assertEqual(list(settings.downloads_dir.glob("*")), [], "临时导出文件应在响应后清理")

    def archive(self, response) -> zipfile.ZipFile:
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.headers["content-type"], "application/zip")
        self.assert_downloads_clean()
        return zipfile.ZipFile(io.BytesIO(response.content))

    def merged_pptx(self, response) -> bytes:
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.headers["content-type"], PPTX_MEDIA_TYPE)
        self.assert_downloads_clean()
        return response.content

    def test_default_merges_current_versions_into_one_pptx_in_selected_order(self):
        first = self.create_resource("第一页", ppt_content=b"first-v1")
        second = self.create_resource("第二页", ppt_content=b"second-v1")
        third = self.create_resource("当前版本", ppt_content=b"old", version_no=1)
        self.add_version(third, version_no=2, ppt_content=b"current-v2")
        self.set_current_version(third, 2)
        selected: list[Path] = []

        def fake_merge(paths: list[Path], output: Path, **_kwargs) -> None:
            selected.extend(paths)
            output.write_bytes(b"<merged>" + b"|".join(path.read_bytes() for path in paths))

        with patch("app.routers.resources.files.merge_pptx_files", side_effect=fake_merge) as merge:
            response = self.bulk_download(
                {"resource_ids": [third, first, first, second]}
            )

        content = self.merged_pptx(response)
        self.assertEqual(content, b"<merged>current-v2|first-v1|second-v1")
        self.assertEqual([path.read_bytes() for path in selected], [b"current-v2", b"first-v1", b"second-v1"])
        self.assertEqual(merge.call_count, 1)
        self.assertIn("单页素材_合并_3项.pptx", unquote(response.headers["content-disposition"]))

    def test_real_merge_produces_valid_multislide_pptx(self):
        first = self.create_resource("红页", ppt_content=self.make_pptx("#c0392b"))
        second = self.create_resource("蓝页", ppt_content=self.make_pptx("#2471a3"))

        response = self.bulk_download({"resource_ids": [second, first]})

        content = self.merged_pptx(response)
        merged_path = self.root / "merged-download.pptx"
        merged_path.write_bytes(content)
        self.assertEqual(ppt.slide_count(merged_path), 2)
        with zipfile.ZipFile(io.BytesIO(content)) as package:
            self.assertIsNone(package.testzip())
        self.assertIn("单页素材_合并_2项.pptx", unquote(response.headers["content-disposition"]))

    def test_separate_pptx_zip_keeps_one_file_per_page_with_unique_names(self):
        first = self.create_resource("同名", ppt_content=b"first-v1")
        second = self.create_resource("同名", ppt_content=b"second-v1")
        third = self.create_resource("当前版本", ppt_content=b"old", version_no=1)
        self.add_version(third, version_no=2, ppt_content=b"current-v2")
        self.set_current_version(third, 2)

        response = self.bulk_download(
            {"resource_ids": [first, first, second, third], "mode": "separate"}
        )

        archive = self.archive(response)
        with archive:
            self.assertEqual(
                archive.namelist(),
                ["同名_v1.pptx", "同名_v1_2.pptx", "当前版本_v2.pptx"],
            )
            self.assertEqual(archive.read("同名_v1.pptx"), b"first-v1")
            self.assertEqual(archive.read("同名_v1_2.pptx"), b"second-v1")
            self.assertEqual(archive.read("当前版本_v2.pptx"), b"current-v2")
        self.assertIn("单页素材_3项.zip", unquote(response.headers["content-disposition"]))

    def test_separate_png_zip_applies_resolution_without_upscaling_small_images(self):
        large = self.create_resource("大图", png_size=(2400, 1200))
        small = self.create_resource("小图", png_size=(320, 180))

        response = self.bulk_download(
            {"resource_ids": [large, small], "mode": "separate", "format": "png", "resolution": "720p"}
        )

        archive = self.archive(response)
        with archive:
            self.assertEqual(
                archive.namelist(),
                ["大图_v1_720p.png", "小图_v1_720p.png"],
            )
            with Image.open(io.BytesIO(archive.read("大图_v1_720p.png"))) as image:
                self.assertEqual(image.size, (1280, 640))
            with Image.open(io.BytesIO(archive.read("小图_v1_720p.png"))) as image:
                self.assertEqual(image.size, (320, 180))

    def test_separate_fonts_archive_contains_all_ppts_fonts_and_missing_list(self):
        first = self.create_resource(
            "甲",
            ppt_content=b"first-ppt",
            font_names=["共享字体", "缺失B"],
            missing_fonts=["缺失B"],
        )
        second = self.create_resource(
            "乙",
            ppt_content=b"second-ppt",
            font_names=["共享字体", "另一字体"],
            missing_fonts=["缺失C", "缺失b"],
        )
        font_path = self.root / "shared.ttf"
        font_path.write_bytes(b"font-data")

        with patch(
            "app.routers.resources.files._build_fonts_bundle",
            return_value=([font_path], []),
        ) as build_fonts:
            response = self.bulk_download(
                {"resource_ids": [first, second], "mode": "separate", "format": "zip"}
            )

        archive = self.archive(response)
        with archive:
            self.assertEqual(
                archive.namelist(),
                ["甲_v1.pptx", "乙_v1.pptx", "fonts/shared.ttf", "missing_fonts.txt"],
            )
            self.assertEqual(archive.read("甲_v1.pptx"), b"first-ppt")
            self.assertEqual(archive.read("乙_v1.pptx"), b"second-ppt")
            self.assertEqual(archive.read("fonts/shared.ttf"), b"font-data")
            self.assertEqual(archive.read("missing_fonts.txt").decode("utf-8"), "缺失B\n缺失C")
        self.assertEqual(build_fonts.call_args.args[1], ["共享字体", "缺失B", "另一字体"])

    def test_merged_fonts_archive_contains_one_pptx_fonts_and_missing_list(self):
        first = self.create_resource(
            "甲",
            ppt_content=b"first-ppt",
            font_names=["共享字体", "缺失B"],
            missing_fonts=["缺失B"],
        )
        second = self.create_resource(
            "乙",
            ppt_content=b"second-ppt",
            font_names=["共享字体", "另一字体"],
            missing_fonts=["缺失C", "缺失b"],
        )
        font_path = self.root / "shared.ttf"
        font_path.write_bytes(b"font-data")

        def fake_merge(paths: list[Path], output: Path, **_kwargs) -> None:
            output.write_bytes(b"<merged>" + b"|".join(path.read_bytes() for path in paths))

        with (
            patch("app.routers.resources.files.merge_pptx_files", side_effect=fake_merge),
            patch(
                "app.routers.resources.files._build_fonts_bundle",
                return_value=([font_path], []),
            ) as build_fonts,
        ):
            response = self.bulk_download(
                {"resource_ids": [second, first], "format": "zip"}
            )

        archive = self.archive(response)
        with archive:
            self.assertEqual(
                archive.namelist(),
                ["单页素材_合并_2项.pptx", "fonts/shared.ttf", "missing_fonts.txt"],
            )
            self.assertEqual(archive.read("单页素材_合并_2项.pptx"), b"<merged>second-ppt|first-ppt")
            self.assertEqual(archive.read("fonts/shared.ttf"), b"font-data")
            self.assertEqual(archive.read("missing_fonts.txt").decode("utf-8"), "缺失C\n缺失b")
        self.assertEqual(build_fonts.call_args.args[1], ["共享字体", "另一字体", "缺失B"])
        self.assertIn("单页素材_合并_2项_含字体.zip", unquote(response.headers["content-disposition"]))

    def test_separate_embedded_pptx_uses_per_page_names_and_reports_failures(self):
        first = self.create_resource("甲", ppt_content=b"first-ppt", font_names=["字体A"])
        second = self.create_resource("乙", ppt_content=b"second-ppt", font_names=["字体B"])

        def embed(ppt_path: Path, _db, font_names: list[str]) -> bytes:
            return b"embedded:" + ppt_path.read_bytes() + b":" + ",".join(font_names).encode()

        with patch("app.routers.resources.files.embed_fonts_in_pptx", side_effect=embed):
            response = self.bulk_download(
                {"resource_ids": [first, second], "mode": "separate", "format": "pptx-embedded"}
            )

        archive = self.archive(response)
        with archive:
            self.assertEqual(
                archive.namelist(),
                ["甲_v1_embedded_fonts.pptx", "乙_v1_embedded_fonts.pptx"],
            )
            self.assertEqual(
                archive.read("甲_v1_embedded_fonts.pptx"),
                "embedded:first-ppt:字体A".encode(),
            )
            self.assertEqual(
                archive.read("乙_v1_embedded_fonts.pptx"),
                "embedded:second-ppt:字体B".encode(),
            )

        def fail(*_args):
            raise FontEmbeddingError("字体无法嵌入")

        with patch("app.routers.resources.files.embed_fonts_in_pptx", side_effect=fail):
            failed = self.bulk_download(
                {"resource_ids": [first, second], "mode": "separate", "format": "pptx-embedded"}
            )
        self.assertEqual(failed.status_code, 422)
        self.assertIn("甲", failed.json()["detail"])
        self.assertIn("字体无法嵌入", failed.json()["detail"])
        self.assert_downloads_clean()

    def test_merged_embedded_pptx_uses_aggregated_fonts_and_reports_embedding_failure(self):
        first = self.create_resource("甲", ppt_content=b"first-ppt", font_names=["字体A"])
        second = self.create_resource("乙", ppt_content=b"second-ppt", font_names=["字体B"])

        def fake_merge(paths: list[Path], output: Path, **_kwargs) -> None:
            output.write_bytes(b"<merged>" + b"|".join(path.read_bytes() for path in paths))

        def embed(ppt_path: Path, _db, font_names: list[str]) -> bytes:
            return b"embedded:" + ppt_path.read_bytes() + b":" + ",".join(font_names).encode()

        with (
            patch("app.routers.resources.files.merge_pptx_files", side_effect=fake_merge),
            patch("app.routers.resources.files.embed_fonts_in_pptx", side_effect=embed) as embed_mock,
        ):
            response = self.bulk_download(
                {"resource_ids": [second, first], "format": "pptx-embedded"}
            )

        content = self.merged_pptx(response)
        self.assertEqual(content, "embedded:<merged>second-ppt|first-ppt:字体B,字体A".encode())
        self.assertEqual(embed_mock.call_args.args[2], ["字体B", "字体A"])
        self.assertIn("单页素材_合并_2项_内嵌字体.pptx", unquote(response.headers["content-disposition"]))

        with (
            patch("app.routers.resources.files.merge_pptx_files", side_effect=fake_merge),
            patch(
                "app.routers.resources.files.embed_fonts_in_pptx",
                side_effect=FontEmbeddingError("字体无法嵌入"),
            ),
        ):
            failed = self.bulk_download(
                {"resource_ids": [first, second], "format": "pptx-embedded"}
            )
        self.assertEqual(failed.status_code, 422)
        self.assertIn("字体无法嵌入", failed.json()["detail"])
        self.assert_downloads_clean()

    def test_summary_returns_selected_order_names_current_versions_and_enforces_management(self):
        first = self.create_resource("甲")
        second = self.create_resource("乙")
        self.add_version(second, version_no=2, ppt_content=b"second-v2")
        self.set_current_version(second, 2)

        response = self.client.post(
            "/api/resources/bulk-summary",
            json={"resource_ids": [second, first, second]},
        )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(
            response.json()["items"],
            [
                {"id": second, "name": "乙", "version_no": 2},
                {"id": first, "name": "甲", "version_no": 1},
            ],
        )

        self.current_user = self.other
        denied = self.client.post(
            "/api/resources/bulk-summary", json={"resource_ids": [first]}
        )
        self.assertEqual(denied.status_code, 403)

    def test_resource_ids_follow_list_sort_order_for_select_all(self):
        second = self.create_resource("B页")
        first = self.create_resource("A页")

        response = self.client.get("/api/resources/ids", params={"sort": "name_asc"})

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["ids"], [first, second])

    def test_requires_management_permission_for_every_selected_resource(self):
        own = self.create_resource("自己的", owner=self.other)
        foreign = self.create_resource("他人的", owner=self.owner)
        self.current_user = self.other

        response = self.bulk_download({"resource_ids": [own, foreign]})

        self.assertEqual(response.status_code, 403)
        self.assertIn("他人的", response.json()["detail"])
        self.assert_downloads_clean()

        self.current_user = self.owner
        public_managed = self.create_resource(
            "公开可管理", owner=self.other, management_scope="public"
        )
        self.current_user = self.other

        def fake_merge(paths: list[Path], output: Path, **_kwargs) -> None:
            output.write_bytes(paths[0].read_bytes())

        with patch("app.routers.resources.files.merge_pptx_files", side_effect=fake_merge):
            allowed = self.bulk_download({"resource_ids": [public_managed]})
        self.assertEqual(self.merged_pptx(allowed), b"pptx-content")
        self.assertIn("单页素材_合并_1项.pptx", unquote(allowed.headers["content-disposition"]))

    def test_missing_file_rejects_whole_selection_in_both_modes_without_partial_archive(self):
        valid = self.create_resource("完整素材", ppt_content=b"valid")
        broken = self.create_resource("缺失素材")
        broken_row = self.db.execute(
            """
            SELECT v.ppt_path FROM resource_versions v
            JOIN resources r ON r.id = v.resource_id AND r.current_version = v.version_no
            WHERE r.id = ?
            """,
            (broken,),
        ).fetchone()
        Path(broken_row["ppt_path"]).unlink()

        for mode in ("merged", "separate"):
            with self.subTest(mode=mode):
                response = self.bulk_download(
                    {"resource_ids": [valid, broken], "mode": mode}
                )
                self.assertEqual(response.status_code, 409)
                self.assertIn("缺失素材", response.json()["detail"])
                self.assert_downloads_clean()

    def test_missing_deleted_resource_and_invalid_payloads_are_rejected(self):
        valid = self.create_resource("完整素材")
        missing = self.bulk_download({"resource_ids": [valid, 999999]})
        self.assertEqual(missing.status_code, 404)
        self.assert_downloads_clean()

        deleted = self.create_resource("已删除素材")
        self.db.execute("UPDATE resources SET deleted_at = ? WHERE id = ?", (now_iso(), deleted))
        self.db.commit()
        deleted_response = self.bulk_download({"resource_ids": [deleted]})
        self.assertEqual(deleted_response.status_code, 404)
        self.assert_downloads_clean()

        png_merged = self.bulk_download(
            {"resource_ids": [valid], "format": "png"}
        )
        self.assertEqual(png_merged.status_code, 400)

        empty = self.bulk_download({"resource_ids": []})
        self.assertEqual(empty.status_code, 422)
        too_many = self.bulk_download({"resource_ids": list(range(1, 1002))})
        self.assertEqual(too_many.status_code, 422)

    def test_oss_input_is_materialized_for_merged_download_and_cleaned_after_response(self):
        resource_id = self.create_resource("OSS素材", ppt_content=self.make_pptx("#27ae60"))
        self.db.execute(
            "UPDATE resource_versions SET ppt_path = ? WHERE resource_id = ?",
            ("oss://test/resources/ppt/source.pptx", resource_id),
        )
        self.db.commit()
        original = self.root / "oss-source.pptx"
        original.write_bytes(self.make_pptx("#8e44ad"))
        materialized = self.root / "materialized-source.pptx"

        def materialize(_: str) -> Path:
            materialized.write_bytes(original.read_bytes())
            return materialized

        with patch("app.services.files.oss_storage.materialize", side_effect=materialize):
            response = self.bulk_download({"resource_ids": [resource_id]})

        content = self.merged_pptx(response)
        result_path = self.root / "oss-merged.pptx"
        result_path.write_bytes(content)
        self.assertEqual(ppt.slide_count(result_path), 1)
        self.assertFalse(materialized.exists())

    def test_bulk_download_and_summary_reject_item_count_over_budget(self):
        ids = [self.create_resource(f"页{i}") for i in range(3)]
        with patch.object(resource_files, "BULK_DOWNLOAD_MAX_ITEMS", 2):
            for mode in ("merged", "separate"):
                response = self.bulk_download({"resource_ids": ids, "mode": mode})
                self.assertEqual(response.status_code, 413)
                self.assertIn("最多", response.json()["detail"])
            summary = self.client.post("/api/resources/bulk-summary", json={"resource_ids": ids})
            self.assertEqual(summary.status_code, 413)
            self.assertIn("最多", summary.json()["detail"])
        self.assert_downloads_clean()
        valid = self.bulk_download({"resource_ids": ids[:2], "mode": "separate"})
        self.assertEqual(valid.status_code, 200, valid.text)
        self.assert_downloads_clean()

    def test_merged_download_rejects_uncompressed_budget_and_cleans_partial_export(self):
        first = self.create_resource("甲", ppt_content=self.make_pptx("#c0392b"))
        second = self.create_resource("乙", ppt_content=self.make_pptx("#2471a3"))
        with patch.object(resource_files, "BULK_DOWNLOAD_MAX_MERGED_UNCOMPRESSED_BYTES", 64):
            response = self.bulk_download({"resource_ids": [first, second]})
        self.assertEqual(response.status_code, 413, response.text)
        self.assertIn("安全上限", response.json()["detail"])
        self.assert_downloads_clean()

    def test_separate_download_rejects_total_source_bytes_over_budget_and_cleans(self):
        first = self.create_resource("甲", ppt_content=b"a" * 64)
        second = self.create_resource("乙", ppt_content=b"b" * 64)
        with patch.object(resource_files, "BULK_DOWNLOAD_MAX_SOURCE_BYTES", 80):
            response = self.bulk_download(
                {"resource_ids": [first, second], "mode": "separate", "format": "pptx"}
            )
        self.assertEqual(response.status_code, 413, response.text)
        self.assertIn("总大小", response.json()["detail"])
        self.assert_downloads_clean()

    def test_merge_core_stops_reading_second_source_at_budget_without_output(self):
        first_path = self.root / "budget-first.pptx"
        first_path.write_bytes(self.make_pptx("#27ae60"))
        second_path = self.root / "budget-second.pptx"
        second_path.write_bytes(self.make_pptx("#8e44ad"))
        first_bytes = sum(info.file_size for info in zipfile.ZipFile(first_path).infolist())
        output = self.root / "budget-output.pptx"

        with self.assertRaises(PptxMergeLimitError) as limited:
            ppt.merge_pptx_files(
                [first_path, second_path],
                output,
                max_uncompressed_bytes=first_bytes + 1,
            )
        self.assertIn("安全上限", str(limited.exception))
        self.assertFalse(output.exists())

        ppt.merge_pptx_files([first_path, second_path], output, max_sources=2)
        self.assertTrue(output.is_file())
        self.assertEqual(ppt.slide_count(output), 2)

    def test_oss_inputs_are_cleaned_per_item_for_separate_zip(self):
        first = self.create_resource("OSS甲", ppt_content=b"first")
        second = self.create_resource("OSS乙", ppt_content=b"second")
        refs = {
            first: "oss://test/resources/ppt/first.pptx",
            second: "oss://test/resources/ppt/second.pptx",
        }
        for resource_id, ref in refs.items():
            self.db.execute(
                "UPDATE resource_versions SET ppt_path = ? WHERE resource_id = ?", (ref, resource_id)
            )
        self.db.commit()
        original_bytes = {refs[first]: b"first-oss", refs[second]: b"second-oss"}
        materialized: list[Path] = []
        snapshots: list[tuple[bool, ...]] = []

        def materialize(ref: str) -> Path:
            path = self.root / f"oss-separate-{len(materialized)}.pptx"
            path.write_bytes(original_bytes[ref])
            materialized.append(path)
            return path

        def normalized(path: Path, _db) -> bytes:
            snapshots.append(tuple(item.exists() for item in materialized))
            return path.read_bytes()

        with (
            patch("app.services.files.oss_storage.materialize", side_effect=materialize),
            patch.object(resource_files, "normalized_pptx_bytes", side_effect=normalized),
        ):
            response = self.bulk_download(
                {"resource_ids": [first, second], "mode": "separate", "format": "pptx"}
            )

        archive = self.archive(response)
        with archive:
            self.assertEqual(archive.read("OSS甲_v1.pptx"), b"first-oss")
            self.assertEqual(archive.read("OSS乙_v1.pptx"), b"second-oss")
        self.assertEqual(snapshots, [(True,), (False, True)])
        self.assertEqual(len(materialized), 2)
        self.assertTrue(all(not item.exists() for item in materialized))
        self.assert_downloads_clean()


if __name__ == "__main__":
    unittest.main()
