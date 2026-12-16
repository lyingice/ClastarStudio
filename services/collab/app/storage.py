"""Private object storage abstraction (Local filesystem + S3-compatible bucket)."""

import os
import pathlib
import tempfile
from typing import Iterator, Optional


class BlobStore:
    def put_bytes(self, workspace_id: str, sha256: str, data: bytes, content_type: str) -> str:
        raise NotImplementedError

    def exists(self, storage_key: str) -> bool:
        raise NotImplementedError

    def read_bytes(self, storage_key: str) -> bytes:
        raise NotImplementedError

    def iter_chunks(self, storage_key: str, chunk_size: int = 65536) -> Iterator[bytes]:
        data = self.read_bytes(storage_key)
        for i in range(0, len(data), chunk_size):
            yield data[i : i + chunk_size]

    def delete(self, storage_key: str) -> None:
        raise NotImplementedError


class LocalBlobStore(BlobStore):
    def __init__(self, root_dir: str | pathlib.Path):
        self.root = pathlib.Path(root_dir).resolve()
        self.root.mkdir(parents=True, exist_ok=True)

    def _key(self, workspace_id: str, sha256: str) -> str:
        return f"{workspace_id}/{sha256[:2]}/{sha256}"

    def _path(self, storage_key: str) -> pathlib.Path:
        norm = storage_key.replace("\\", "/").lstrip("/")
        target = (self.root / norm).resolve()
        if target != self.root and self.root not in target.parents:
            raise ValueError("Storage key escapes blob root.")
        return target

    def put_bytes(self, workspace_id: str, sha256: str, data: bytes, content_type: str) -> str:
        key = self._key(workspace_id, sha256)
        target = self._path(key)
        if target.is_file():
            return key
        target.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_path = tempfile.mkstemp(prefix=".blob-", dir=str(target.parent))
        try:
            with os.fdopen(fd, "wb") as fh:
                fh.write(data)
            os.replace(tmp_path, target)
        except Exception:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
            raise
        return key

    def exists(self, storage_key: str) -> bool:
        return self._path(storage_key).is_file()

    def read_bytes(self, storage_key: str) -> bytes:
        return self._path(storage_key).read_bytes()

    def iter_chunks(self, storage_key: str, chunk_size: int = 65536) -> Iterator[bytes]:
        with self._path(storage_key).open("rb") as fh:
            while True:
                chunk = fh.read(chunk_size)
                if not chunk:
                    break
                yield chunk

    def delete(self, storage_key: str) -> None:
        path = self._path(storage_key)
        try:
            path.unlink()
        except FileNotFoundError:
            pass


class S3BlobStore(BlobStore):
    """Private S3-compatible bucket adapter (MinIO / AWS S3 / R2)."""

    def __init__(
        self,
        bucket: str,
        endpoint_url: Optional[str] = None,
        region_name: Optional[str] = None,
        access_key: Optional[str] = None,
        secret_key: Optional[str] = None,
        prefix: str = "collab-blobs/",
    ):
        import boto3  # type: ignore

        self.bucket = bucket
        self.prefix = prefix.strip("/") + "/" if prefix else ""
        self.client = boto3.client(
            "s3",
            endpoint_url=endpoint_url,
            region_name=region_name or "us-east-1",
            aws_access_key_id=access_key,
            aws_secret_access_key=secret_key,
        )

    def _key(self, workspace_id: str, sha256: str) -> str:
        return f"{self.prefix}{workspace_id}/{sha256[:2]}/{sha256}"

    def put_bytes(self, workspace_id: str, sha256: str, data: bytes, content_type: str) -> str:
        key = self._key(workspace_id, sha256)
        self.client.put_object(
            Bucket=self.bucket,
            Key=key,
            Body=data,
            ContentType=content_type,
        )
        return key

    def exists(self, storage_key: str) -> bool:
        try:
            self.client.head_object(Bucket=self.bucket, Key=storage_key)
            return True
        except Exception:
            return False

    def read_bytes(self, storage_key: str) -> bytes:
        resp = self.client.get_object(Bucket=self.bucket, Key=storage_key)
        return resp["Body"].read()

    def iter_chunks(self, storage_key: str, chunk_size: int = 65536) -> Iterator[bytes]:
        resp = self.client.get_object(Bucket=self.bucket, Key=storage_key)
        body = resp["Body"]
        try:
            while True:
                chunk = body.read(chunk_size)
                if not chunk:
                    break
                yield chunk
        finally:
            body.close()

    def delete(self, storage_key: str) -> None:
        self.client.delete_object(Bucket=self.bucket, Key=storage_key)
