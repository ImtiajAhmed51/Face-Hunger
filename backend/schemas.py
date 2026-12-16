"""Pydantic request bodies for the /api contract."""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, Field, SecretStr


class NameBody(BaseModel):
    name: str
class BackfillBody(BaseModel):
    limit: int = 150


class NonFaceBody(BaseModel):
    apply: bool = False
    min_detection: float = Field(0.60, ge=0.1, le=0.99)
    min_size: int = Field(24, ge=4, le=256)
    min_quality: float = Field(0.30, ge=0.0, le=1.0)


class AutoIdentityBody(BaseModel):
    apply: bool = False
    level: Literal["conservative", "balanced", "aggressive"] = "balanced"


class MergeConfidentBody(BaseModel):
    apply: bool = False
    limit: int = Field(25, ge=1, le=200)

class MergeBody(BaseModel):
    target_id: int
    # Red conflicts (same picture, kept apart, different names) need this explicit confirmation.
    acknowledge_conflicts: bool = False


class MoveFacesBody(BaseModel):
    face_ids: list[int]
    target_id: Optional[int] = None
    name: Optional[str] = None


class ReviewBody(BaseModel):
    decision: str  # yes | no
    # Apply the decision to the same person's other unreviewed faces in this photo or video
    # (same video track, or a near-identical face), so one answer is not asked again and again.
    group: bool = False


class BulkReviewBody(ReviewBody):
    face_ids: list[int] = Field(min_length=1, max_length=500)


class ConfirmBody(BaseModel):
    confirm: str


class ExclusionBody(BaseModel):
    person_id: int
    media_id: int


class ParseSearchBody(BaseModel):
    query: str
    embed: bool = False  # include the SigLIP text vector in the response


class SeparateBody(BaseModel):
    person_a: int
    person_b: int


class LibraryBody(BaseModel):
    path: str
    name: Optional[str] = None
    ignored: Optional[list[str]] = None


class LibraryPatchBody(BaseModel):
    ignored: Optional[list[str]] = None
    name: Optional[str] = Field(default=None, max_length=120)
    paused: Optional[bool] = None
    scan_videos: Optional[bool] = None
    poll_minutes: Optional[int] = Field(default=None, ge=1, le=1440)
    concurrency: Optional[int] = Field(default=None, ge=1, le=16)
    pause_on_battery: Optional[bool] = None


class IndexBody(BaseModel):
    library_id: int
    force: bool = False
    retry_failed: bool = False


class SettingsPatch(BaseModel):
    matching_threshold: Optional[float] = None
    review_threshold: Optional[float] = None
    detection_size: Optional[int] = None
    video_interval: Optional[float] = None
    theme: Optional[str] = None
    multi_scale: Optional[bool] = None
    adaptive_video: Optional[bool] = None
    min_face_quality: Optional[float] = None
    video_min_sharpness: Optional[float] = None
    review_confidence_threshold: Optional[float] = None
    review_confidence_margin: Optional[float] = None
    review_auto_confirm: Optional[bool] = None
    video_min_face_px: Optional[int] = None
    video_min_pose: Optional[float] = None
    video_min_detection: Optional[float] = None
    auto_confirm: Optional[bool] = None
    auto_identity: Optional[bool] = None
    auto_identity_level: Optional[Literal["conservative", "balanced", "aggressive"]] = None
    auto_confirm_threshold: Optional[float] = None
    dino_similarity_threshold: Optional[float] = None
    vlm_enabled: Optional[bool] = None


class MaintenanceBody(BaseModel):
    action: str
    confirm: str


class MoveMediaBody(BaseModel):
    destination: str
    media_ids: Optional[list[int]] = None  # if set, only these; else all media with this person's faces


class PurgeMediaBody(BaseModel):
    media_ids: list[int]
    confirm: str  # must be "DELETE"



class IgnoreDuplicateBody(BaseModel):
    media_ids: list[int]



class HybridSearchBody(BaseModel):
    text: Optional[str] = None
    people: list[int] = Field(default_factory=list)
    people_mode: Literal["ANY", "ALL"] = "ANY"
    exclude_people: list[int] = Field(default_factory=list)
    date_from: Optional[str] = None
    date_to: Optional[str] = None
    kind: Optional[Literal["photo", "video"]] = None
    min_quality: Optional[float] = Field(None, ge=0, le=1)
    name: Optional[str] = None
    deleted: bool = False
    similar_media_id: Optional[int] = None
    similar_face_id: Optional[int] = None
    # How many clear faces are in the picture (photos: the whole photo; videos: the most in one frame).
    # Both optional: a request without them behaves exactly as before.
    faces_min: Optional[int] = Field(None, ge=0, le=50)
    faces_max: Optional[int] = Field(None, ge=0, le=50)
    weights: dict[str, float] = Field(default_factory=dict)
    expansions: list[str] = Field(default_factory=list)  # alternative phrasings, fused at lower weight
    page: int = Field(1, ge=1)
    limit: int = Field(60, ge=1, le=200)


class SavedSearchBody(BaseModel):
    name: str
    query: HybridSearchBody


class SavedSearchRunBody(BaseModel):
    page: int = Field(1, ge=1)
    limit: int = Field(60, ge=1, le=200)


class JobBody(BaseModel):
    kind: str
    payload: dict = Field(default_factory=dict)
    priority: int = Field(50, ge=0, le=100)


class IntegrityCheckBody(BaseModel):
    verify_sample: int = Field(5000, ge=100, le=10_000_000)


class BackupExportBody(BaseModel):
    include_thumbnails: bool = False


class BackupRestoreBody(BaseModel):
    name: str


class EventRenameBody(BaseModel):
    name: str


class EventMergeBody(BaseModel):
    event_ids: list[int]


class EventSplitBody(BaseModel):
    media_id: int


class EventMoveBody(BaseModel):
    media_ids: list[int]


class EventDetectBody(BaseModel):
    full: bool = False


class MomentSearchBody(BaseModel):
    text: str
    limit: int = Field(40, ge=1, le=200)
    people: list[int] = Field(default_factory=list)


class AuditedChange(BaseModel):
    audit_id: int | None


class AlbumItemsAdded(AuditedChange):
    added: int


class AlbumCreated(AlbumItemsAdded):
    album_id: int


class AlbumItemsRemoved(AuditedChange):
    removed: int


class FavoritesChanged(AuditedChange):
    changed: int
    skipped_ids: list[int]


class AlbumBody(BaseModel):
    name: str
    media_ids: list[int] = Field(default_factory=list)


class AlbumItemsBody(BaseModel):
    media_ids: list[int]


class FavoriteBody(BaseModel):
    media_ids: list[int]
    favorite: bool = True


class MediaBatchBody(BaseModel):
    media_ids: list[int]


class CollectionBody(BaseModel):
    name: str
    query: HybridSearchBody


class DuplicateGroupDecision(BaseModel):
    keep: list[int] = Field(default_factory=list)
    remove: list[int]


class ResolveDuplicatesBody(BaseModel):
    groups: list[DuplicateGroupDecision]
    free_space: bool = False


class CropBody(BaseModel):
    x: float
    y: float
    w: float
    h: float


class EditPatchBody(BaseModel):
    rotation: Optional[int] = None
    flip_h: Optional[bool] = None
    flip_v: Optional[bool] = None
    crop: Optional[CropBody] = None
    rating: Optional[int] = None
    label: Optional[str] = None
    flag: Optional[str] = None


class EditRevertBody(BaseModel):
    history_id: Optional[int] = None


class PackageImportBody(BaseModel):
    source: str
    passphrase: str
    conflict: Literal["skip", "keep_both", "overwrite"] = "keep_both"


class RewriteBody(BaseModel):
    query: str
    use_model: bool = True


class AlbumGenerateBody(BaseModel):
    prompt: str
    size: int = Field(30, ge=1, le=200)
    captions: int = Field(8, ge=0, le=40)


class StorageCleanupBody(BaseModel):
    media_ids: list[int]
    free_space: bool = True


class UpgradeStartBody(BaseModel):
    to_key: str


class UpgradeSwitchBody(BaseModel):
    force: bool = False


class UpgradeCompareBody(BaseModel):
    similar_media_id: Optional[int] = None
    text: Optional[str] = None
    limit: int = Field(12, ge=1, le=60)


class FsAllowBody(BaseModel):
    paths: list[str] = Field(min_length=1, max_length=50)


class ShareConnectBody(BaseModel):
    protocol: Literal["smb", "nfs", "afp", "webdav"] = "smb"
    server: str = Field(min_length=1, max_length=253)
    share: str = Field(min_length=1, max_length=200)
    username: Optional[str] = Field(default=None, max_length=200)
    password: Optional[SecretStr] = None  # never logged, never stored by the app
    guest: bool = False
    remember: bool = False


class LibraryRelinkBody(BaseModel):
    path: str = Field(min_length=1, max_length=2000)
    apply: bool = False


class LibraryScanBody(BaseModel):
    force: bool = False
    quick: bool = False
