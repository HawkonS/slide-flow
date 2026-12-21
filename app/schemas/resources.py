"""Schemas / resources."""

from __future__ import annotations

from app.schemas.base import ApiPayload
from pydantic import Field
from typing import Annotated, Literal


class ResourceDeleteOptions(ApiPayload):
    reference_action: Literal["preserve", "remove"] | None = None
    confirmation_token: str | None = Field(default=None, max_length=200)


class ResourceDeletePreviewPayload(ApiPayload):
    resource_ids: list[Annotated[int, Field(gt=0, strict=True)]] = Field(min_length=1, max_length=1000)
    scope: Literal["all", "latest"] = "all"


class ResourceBatchDeletePayload(ResourceDeletePreviewPayload, ResourceDeleteOptions):
    pass


class ResourceBulkDownloadPayload(ApiPayload):
    """批量下载所选素材的当前版本；默认按传入顺序合并为一份 PPT。"""

    resource_ids: list[Annotated[int, Field(gt=0, strict=True)]] = Field(min_length=1, max_length=1000)
    mode: Literal["merged", "separate"] = "merged"
    format: Literal["pptx-embedded", "pptx", "zip", "png"] = "pptx"
    resolution: Literal["4k", "2k", "1080p", "720p"] = "4k"


class ResourceBulkSummaryPayload(ApiPayload):
    """批量读取可下载素材的名称与当前版本，用于确认合并页序。"""

    resource_ids: list[Annotated[int, Field(gt=0, strict=True)]] = Field(min_length=1, max_length=1000)


class ResourceMergePayload(ApiPayload):
    """把一个素材的整条版本序列并入另一个素材。"""

    source_resource_id: Annotated[int, Field(gt=0, strict=True)]
    confirm_source_deletion: bool = False


class MissingResourceCleanupPayload(ApiPayload):
    preview: bool = True
    confirmation_token: str | None = Field(default=None, max_length=200)


class MetadataPayload(ApiPayload):
    name: str
    subject: str = ""
    tags: str = ""
    status: str = ""
    visibility_scope: str
    visible_user_ids: list[int] = Field(default_factory=list)
    visible_user_tags: list[str] = Field(default_factory=list)
    management_scope: str
    manage_user_ids: list[int] = Field(default_factory=list)
    manage_user_tags: list[str] = Field(default_factory=list)


class TitleSyncPreviewPayload(ApiPayload):
    name: str
    template_id: int | None = Field(default=None, gt=0)
    rebuild_from_template: bool = False
    current_title: str | None = Field(default=None, max_length=500)


class TitleGovernanceDecisionPayload(ApiPayload):
    action: Literal["confirm", "ignore", "reset"]
    name: str | None = Field(default=None, max_length=120)


class TitleGovernanceBulkDecisionItem(ApiPayload):
    resource_id: Annotated[int, Field(gt=0)]
    name: str | None = Field(default=None, max_length=120)


class TitleGovernanceBulkDecisionPayload(ApiPayload):
    action: Literal["confirm", "ignore"]
    items: list[TitleGovernanceBulkDecisionItem] = Field(..., min_length=1, max_length=1000)


class TitleGovernanceApplyPayload(ApiPayload):
    resource_ids: list[Annotated[int, Field(gt=0)]] = Field(..., min_length=1, max_length=5000)


class ShareLinkPayload(ApiPayload):
    """分享链接有效期；原始令牌只在创建响应中返回一次。"""

    expires_in_days: int = Field(default=7, ge=1, le=30)


class ShareLinksBulkPayload(ApiPayload):
    link_ids: list[Annotated[int, Field(gt=0)]] = Field(..., min_length=1, max_length=1000)


class CommonRemarkPayload(ApiPayload):
    content_html: str
    apply_scope: str = "latest"
    version_id: int | None = None


class PersonalRemarkPayload(ApiPayload):
    content_html: str
    version_id: int | None = None
