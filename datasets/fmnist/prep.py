# Build-time only: cache Fashion-MNIST (70k images, 10 balanced classes); raw pixels plus a 50-d PCA view.
import gzip
import os

import numpy as np
from _fetch import fetch
from sklearn.decomposition import PCA

OUT = os.environ["OUT"]
# A fixed commit of zalandoresearch/fashion-mnist, not master.
base = "https://raw.githubusercontent.com/zalandoresearch/fashion-mnist/b2617bb6d3ffa2e429640350f613e3291e10b141/data/fashion/"
SHA = {
    "train-images-idx3-ubyte.gz": "3aede38d61863908ad78613f6a32ed271626dd12800ba2636569512369268a84",
    "train-labels-idx1-ubyte.gz": "a04f17134ac03560a47e3764e11b92fc97de4d1bfaf8ba1a3aa29af54cc90845",
    "t10k-images-idx3-ubyte.gz": "346e55b948d973a97e58d2351dde16a484bd415d4595297633bb08f03db6a073",
    "t10k-labels-idx1-ubyte.gz": "67da17c76eaffca5446c3361aaab5c3cd6d1c2608764d35dfb1850b086bf8dd5",
}
imgs, labs = [], []
for split in ["train", "t10k"]:
    img, lab = f"{split}-images-idx3-ubyte.gz", f"{split}-labels-idx1-ubyte.gz"
    imgs.append(np.frombuffer(gzip.decompress(fetch(base + img, SHA[img])), np.uint8, offset=16).reshape(-1, 784))
    labs.append(np.frombuffer(gzip.decompress(fetch(base + lab, SHA[lab])), np.uint8, offset=8))
X = np.concatenate(imgs)
y = np.concatenate(labs).astype(np.int64)
X50 = PCA(50, random_state=0).fit_transform(X.astype(np.float32) / 255).astype(np.float32)
names = np.array(["tshirt", "trouser", "pullover", "dress", "coat", "sandal", "shirt", "sneaker", "bag", "boot"])
np.savez_compressed(f"{OUT}/fmnist.npz", X_u8=X, X50=X50, y=y, class_names=names)
print("fmnist", X.shape, np.bincount(y))
