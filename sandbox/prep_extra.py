# Build-time only: cache MAGIC gamma, California housing and Fashion-MNIST, since the sandbox has no network.
import gzip
import urllib.request

import numpy as np
from sklearn.datasets import fetch_california_housing
from sklearn.decomposition import PCA


def get(url):
    return urllib.request.urlopen(url, timeout=300).read()  # noqa: S310 (hardcoded https URLs only)


def z(a):
    a = a.astype(np.float64)
    return ((a - a.mean(0)) / a.std(0)).astype(np.float32)


# MAGIC gamma telescope: 19,020 rows, 10 continuous features, 2 classes (g/h).
rows = [line.split(",") for line in get("https://archive.ics.uci.edu/ml/machine-learning-databases/magic/magic04.data").decode().split()]
X = np.array([r[:10] for r in rows], dtype=np.float64)
y = np.array([0 if r[10] == "g" else 1 for r in rows])
np.savez_compressed("/data/magic.npz", X=z(X), y=y, class_names=np.array(["gamma", "hadron"]))
print("magic", X.shape, np.bincount(y))

# California housing: 20,640 rows, 8 features; classes are price quartiles.
ca = fetch_california_housing(data_home="/tmp/skl")  # noqa: S108 (throwaway build-layer cache)
y = np.searchsorted(np.quantile(ca.target, [0.25, 0.5, 0.75]), ca.target, side="right")
np.savez_compressed("/data/calhousing.npz", X=z(ca.data), y=y, target=ca.target.astype(np.float32), feature_names=np.array(ca.feature_names))
print("calhousing", ca.data.shape, np.bincount(y))

# Fashion-MNIST: 70k images, 10 balanced classes; raw pixels in [0,1] plus a 50-d PCA view.
base = "https://raw.githubusercontent.com/zalandoresearch/fashion-mnist/master/data/fashion/"
imgs, labs = [], []
for split in ["train", "t10k"]:
    imgs.append(np.frombuffer(gzip.decompress(get(base + f"{split}-images-idx3-ubyte.gz")), np.uint8, offset=16).reshape(-1, 784))
    labs.append(np.frombuffer(gzip.decompress(get(base + f"{split}-labels-idx1-ubyte.gz")), np.uint8, offset=8))
X = np.concatenate(imgs)
y = np.concatenate(labs).astype(np.int64)
X50 = PCA(50, random_state=0).fit_transform(X.astype(np.float32) / 255).astype(np.float32)
names = np.array(["tshirt", "trouser", "pullover", "dress", "coat", "sandal", "shirt", "sneaker", "bag", "boot"])
np.savez_compressed("/data/fmnist.npz", X_u8=X, X50=X50, y=y, class_names=names)
print("fmnist", X.shape, np.bincount(y))
