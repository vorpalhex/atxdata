"""Bounded byte verification; ETag and object metadata are not integrity proofs."""
import hashlib
import re
from botocore.exceptions import ClientError

BLOCK = 1024 * 1024


def digest_stream(stream):
    digest = hashlib.sha256()
    length = 0
    while block := stream.read(BLOCK):
        digest.update(block)
        length += len(block)
    return digest.hexdigest(), length


def version_id(response):
    version = response.get("VersionId")
    if not isinstance(version, str) or not re.fullmatch(r"[\x21-\x7e]{1,1024}", version) or version == "null":
        raise ValueError("An enabled versioned bucket is required")
    return version


def existing_version(s3, bucket, key):
    try:
        return version_id(s3.head_object(Bucket=bucket, Key=key))
    except ClientError as error:
        if error.response["Error"]["Code"] in {"404", "NoSuchKey", "NotFound"}:
            return None
        raise


def verify_get(s3, bucket, key, version, expected):
    response = s3.get_object(Bucket=bucket, Key=key, VersionId=version)
    body = response["Body"]
    try:
        if response.get("ContentEncoding") not in (None, ""):
            raise ValueError("Original ContentEncoding must be absent or empty")
        actual = digest_stream(body)
    finally:
        body.close()
    if version_id(response) != version or actual != expected or response.get("ContentLength") != actual[1]:
        raise ValueError("Original S3 readback integrity mismatch")


def publish_object(s3, bucket, record):
    with record.path.open("rb") as source:
        expected = digest_stream(source)
        if expected[0] != record.sha256:
            raise ValueError("Source SHA256 mismatch")
        version = existing_version(s3, bucket, record.key)
        if version is None:
            source.seek(0)
            version = upload(s3, bucket, record, source, expected[1])
    verify_get(s3, bucket, record.key, version, expected)
    return version, expected[1]


PART_SIZE = 8 * 1024 * 1024


def upload_parts(s3, target, source):
    parts = []
    while block := source.read(PART_SIZE):
        number = len(parts) + 1
        response = s3.upload_part(**target, PartNumber=number, Body=block)
        parts.append({"PartNumber": number, "ETag": response["ETag"]})
    return parts


def multipart_upload(s3, bucket, record, source):
    target = {"Bucket": bucket, "Key": record.key}
    response = s3.create_multipart_upload(**target, ContentType=record.media_type)
    target["UploadId"] = response["UploadId"]
    try:
        parts = upload_parts(s3, target, source)
        return s3.complete_multipart_upload(
            **target, MultipartUpload={"Parts": parts}, IfNoneMatch="*",
        )
    except BaseException:
        s3.abort_multipart_upload(**target)
        raise


def upload(s3, bucket, record, source, length):
    if length >= PART_SIZE:
        response = multipart_upload(s3, bucket, record, source)
    else:
        response = s3.put_object(Bucket=bucket, Key=record.key, Body=source,
                                 IfNoneMatch="*", ContentType=record.media_type)
    return version_id(response)
