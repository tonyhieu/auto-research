# Shared helper for datasets/<name>/prep.py: downloads that fail on a checksum mismatch.
import hashlib
import urllib.request


def fetch(url, sha256):
    """Download url and return its bytes; raises if the sha256 does not match."""
    data = urllib.request.urlopen(url, timeout=300).read()  # noqa: S310 (hardcoded https URLs only)
    got = hashlib.sha256(data).hexdigest()
    if got != sha256:
        raise RuntimeError(f"{url}: sha256 {got}, expected {sha256}")
    return data

