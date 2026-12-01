# Build-time only: cache MAGIC gamma telescope (19,020 rows, 10 continuous features, 2 classes g/h).
import os

import numpy as np
from _fetch import fetch

OUT = os.environ["OUT"]
URL = "https://archive.ics.uci.edu/ml/machine-learning-databases/magic/magic04.data"


def z(a):
    a = a.astype(np.float64)
    return ((a - a.mean(0)) / a.std(0)).astype(np.float32)


rows = [line.split(",") for line in fetch(URL, "e9314b7ebd4b4b59a3b3d65f7316663963777b16a46786877651dbbaa640b36a").decode().split()]
X = np.array([r[:10] for r in rows], dtype=np.float64)
y = np.array([0 if r[10] == "g" else 1 for r in rows])
np.savez_compressed(f"{OUT}/magic.npz", X=z(X), y=y, class_names=np.array(["gamma", "hadron"]))
print("magic", X.shape, np.bincount(y))
