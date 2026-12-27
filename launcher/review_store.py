"""Shared annotations, scoped by output root for custom batch directories."""
from glob import escape
import hashlib
import json
import os
from pathlib import Path
import tempfile
import threading

from launcher.training_material import clean_reviews

# A desktop save holds this across its revision check and the atomic replacement.
write_lock = threading.RLock()


def _namespace(root: str) -> str:
    return hashlib.sha256(os.path.normcase(root).encode('utf-8')).hexdigest()[:16]


def review_path(batch_dir: Path) -> Path:
    batch = Path(batch_dir).resolve()
    root = batch.parent.parent / 'annotations'
    suffix = ''
    if os.path.normcase(batch.parent.name) != 'output':
        suffix = '.' + _namespace(batch.parent.name)
    path = root / (batch.name + suffix + '.json')
    if path.resolve().parent != root.resolve():
        raise ValueError('标注保存路径无效')
    return path


def _same_batch(owner: Path, batch: Path, annotation: Path) -> bool:
    owner = owner.resolve()
    if owner == batch:
        return True
    # A portable copy can coexist with the original. Only the local annotations
    # directory and the same output-root/batch pair can establish that identity.
    root = batch.parent.parent
    return (owner.parent.parent != root
            and Path(owner.parent.name, owner.name) == Path(batch.parent.name, batch.name)
            and annotation.resolve().parent == root / 'annotations')


def existing_review_path(batch_dir: Path) -> Path:
    batch = Path(batch_dir).resolve()
    current = review_path(batch)
    if current.exists():
        return current
    legacy = current.with_name(batch.name + '.json')
    if legacy != current:
        # Earlier custom roots used the absolute path hash. Match the recorded
        # root name as well, so a moved sibling's annotation cannot be claimed.
        for path in current.parent.glob(escape(batch.name) + '.' + '?' * 16 + '.json'):
            data = json.loads(path.read_text(encoding='utf-8'))
            if not isinstance(data, dict) or not data.get('batch_dir'):
                continue
            owner = Path(data['batch_dir'])
            if (path.stem == batch.name + '.' + _namespace(str(owner.parent))
                    and _same_batch(owner, batch, path)):
                return path
    if legacy != current and legacy.is_file():
        data = json.loads(legacy.read_text(encoding='utf-8'))
        owner = data.get('batch_dir') if isinstance(data, dict) else None
        # A pre-namespace file without an owner is usable only for a unique batch.
        if owner:
            belongs = _same_batch(Path(owner), batch, legacy)
        else:
            belongs = not any(folder != batch.parent and (folder / batch.name).is_dir()
                              for folder in batch.parent.parent.iterdir())
        if belongs:
            return legacy
    return batch / 'review_v2.json'


def read_review(batch_dir: Path, *, preserve_fields: bool = False) -> dict:
    path = existing_review_path(batch_dir)
    if not path.exists():
        return {}
    data = json.loads(path.read_text(encoding='utf-8'))
    if not isinstance(data, dict) or not isinstance(data.get('cluster_override', {}), dict):
        raise ValueError('标注格式无效')
    batch = Path(batch_dir).resolve()
    if path.parent != batch and data.get('batch_dir') and not _same_batch(Path(data['batch_dir']), batch, path):
        raise ValueError('标注文件属于其他批次，请核对输出目录')
    if not isinstance(data.setdefault('reviews', {}), dict):
        raise ValueError('标注格式无效')
    if type(data.setdefault('revision', 0)) is not int or data['revision'] < 0:
        raise ValueError('标注版本号无效')
    if not preserve_fields:
        data['reviews'] = clean_reviews(data['reviews'])
    return data


def write_review(batch_dir: Path, data: dict, *, preserve_fields: bool = False) -> Path:
    """Publish the next on-disk revision, returning it in data only on success."""
    path = review_path(batch_dir)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {**data, 'batch_dir': str(Path(batch_dir).resolve())}
    if not preserve_fields:
        payload['reviews'] = clean_reviews(data.get('reviews', {}))
    if payload.get('reviews') and not any((Path(batch_dir) / name).is_file()
                                          for name in ('batch_manifest.json', 'manifest.json')):
        # A loose WAV directory has no persistent ordinal order. Bind every named review.
        payload['reviews'] = {
            key: {**item, 'audio_rel': item['filename']}
            if isinstance(item, dict) and item.get('filename') and 'audio_rel' not in item else item
            for key, item in payload['reviews'].items()
        }
    with write_lock:
        current = read_review(batch_dir, preserve_fields=True)
        payload['revision'] = current.get('revision', 0) + 1
        descriptor, name = tempfile.mkstemp(dir=path.parent, suffix='.review.tmp')
        temporary = Path(name)
        try:
            with os.fdopen(descriptor, 'w', encoding='utf-8') as stream:
                json.dump(payload, stream, ensure_ascii=False, indent=2)
                stream.flush()
                os.fsync(stream.fileno())
            temporary.replace(path)
            data.update(revision=payload['revision'], batch_dir=payload['batch_dir'])
        finally:
            temporary.unlink(missing_ok=True)
    return path
