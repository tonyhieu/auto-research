# Build-time only: cache California housing (20,640 rows, 8 features); classes are price quartiles.
# fetch_california_housing checks its own pinned URL and sha256 (scikit-learn RemoteFileMetadata).
import os

import numpy as np
from sklearn.datasets import fetch_california_housing

OUT = os.environ["OUT"]


def z(a):
    a = a.astype(np.float64)
    return ((a - a.mean(0)) / a.std(0)).astype(np.float32)


ca = fetch_california_housing(data_home="/tmp/skl")  # noqa: S108 (throwaway build cache)
y = np.searchsorted(np.quantile(ca.target, [0.25, 0.5, 0.75]), ca.target, side="right")
np.savez_compressed(f"{OUT}/calhousing.npz", X=z(ca.data), y=y, target=ca.target.astype(np.float32), feature_names=np.array(ca.feature_names))
print("calhousing", ca.data.shape, np.bincount(y))
